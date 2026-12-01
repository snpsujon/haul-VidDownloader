package app.haul.engine

import android.content.Context
import android.util.Log
import app.haul.data.Accounts
import app.haul.data.Channel
import app.haul.data.DownloadEntity
import app.haul.data.MediaType
import app.haul.data.SponsorBlockMode
import app.haul.data.SubtitleMode
import com.yausername.aria2c.Aria2c
import com.yausername.ffmpeg.FFmpeg
import com.yausername.youtubedl_android.YoutubeDL
import com.yausername.youtubedl_android.YoutubeDLRequest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.TimeUnit

class EngineException(message: String, val log: String, val canceled: Boolean = false) : Exception(message)

/** [extras] are files saved alongside the main one, such as .srt subtitles. */
data class DownloadResult(val file: File, val log: String, val extras: List<File> = emptyList())

/**
 * The on-device download engine: yt-dlp running on the bundled Python, with FFmpeg and aria2c.
 * Wraps youtubedl-android so the rest of the app never touches it directly.
 */
class YtDlp(private val context: Context, private val accounts: Accounts) {

    sealed interface State {
        data object Starting : State
        data object Ready : State
        data class Broken(val message: String) : State
    }

    private val _state = MutableStateFlow<State>(State.Starting)
    val state: StateFlow<State> = _state

    private val initLock = Mutex()
    private val updateLock = Mutex()

    suspend fun ensureReady(): Boolean = initLock.withLock {
        if (_state.value == State.Ready) return@withLock true
        withContext(Dispatchers.IO) {
            try {
                YoutubeDL.init(context)
                FFmpeg.init(context)
                runCatching { Aria2c.init(context) }
                _state.value = State.Ready
                true
            } catch (t: Throwable) {
                Log.e(TAG, "engine init failed", t)
                _state.value = State.Broken(t.message ?: "The download engine could not start.")
                false
            }
        }
    }

    /** The yt-dlp version in use: the updated one if any, else what is bundled in the APK. */
    suspend fun version(): String? = withContext(Dispatchers.IO) {
        YoutubeDL.versionName(context)?.let { normaliseVersion(it) } ?: runVersion()
    }

    /** Set only after an in-app update; null while the bundled yt-dlp is in use. */
    fun updatedVersion(): String? = YoutubeDL.versionName(context)

    /** Runs `yt-dlp --version` against the current binary. */
    suspend fun runVersion(): String? = withContext(Dispatchers.IO) {
        if (!ensureReady()) return@withContext null
        runCatching {
            YoutubeDL.execute(YoutubeDLRequest(emptyList<String>()).addOption("--version"), null, false, null).out.trim()
        }.getOrNull()?.takeIf { it.isNotEmpty() }
    }

    /** Reads formats and metadata for a link. Playlists come back flat (entries only). */
    suspend fun fetch(url: String, processId: String): MediaInfo = withContext(Dispatchers.IO) {
        if (!ensureReady()) throw EngineException("The download engine could not start.", "")
        val req = YoutubeDLRequest(url)
            .addOption("--dump-single-json")
            .addOption("--flat-playlist")
            .addOption("--no-warnings")
            .addOption("--socket-timeout", 20)
        addJsRuntime(req)
        val cookies = accounts.cookieFileFor(url, processId)?.also { req.addOption("--cookies", it.absolutePath) }
        try {
            val res = YoutubeDL.execute(req, processId, false, null)
            MediaInfo.parse(res.out, url)
        } catch (e: YoutubeDL.CanceledException) {
            throw EngineException("Canceled", "", canceled = true)
        } catch (e: org.json.JSONException) {
            throw EngineException("Could not read what the site sent back.", e.message ?: "")
        } catch (e: Exception) {
            throw EngineException(e.message ?: "Failed", e.message ?: "")
        } finally {
            cookies?.delete()
        }
    }

    fun cancel(processId: String): Boolean = runCatching { YoutubeDL.destroyProcessById(processId) }.getOrDefault(false)

    /**
     * Downloads one queue row into [workDir]. Partial files stay there between attempts,
     * so pausing or retrying picks up where it stopped.
     */
    suspend fun download(
        item: DownloadEntity,
        workDir: File,
        useAria2c: Boolean,
        processId: String,
        sponsorBlock: SponsorBlockMode = SponsorBlockMode.OFF,
        splitChapters: Boolean = false,
        onProgress: (ProgressSnapshot) -> Unit,
    ): DownloadResult = withContext(Dispatchers.IO) {
        if (!ensureReady()) throw EngineException("The download engine could not start.", "")
        workDir.mkdirs()
        val req = YoutubeDLRequest(item.url)
        req.addOption("--no-playlist")
        req.addOption("--newline")
        req.addOption("--no-mtime")
        req.addOption("--continue")
        req.addOption("--progress-template", ProgressParser.TEMPLATE)
        req.addOption("--socket-timeout", 30)
        req.addOption("--retries", 5)
        req.addOption("--fragment-retries", 10)
        req.addCommands(listOf("--retry-sleep", "exp=1:20", "--retry-sleep", "fragment:exp=1:20"))
        req.addOption("-P", workDir.absolutePath)
        req.addOption("-o", OUTPUT_TEMPLATE)
        req.addOption("-f", item.formatSelector)
        req.addCommands(SAFE_NAME_ARGS)
        req.addOption("--embed-metadata")
        addJsRuntime(req)
        val trim = TrimRange.decode(item.trim)
        trim?.let { req.addCommands(Trim.ytDlpArgs(it)) }
        when (sponsorBlock) {
            SponsorBlockMode.REMOVE -> req.addOption("--sponsorblock-remove", SPONSOR_CATEGORIES)
            SponsorBlockMode.MARK -> req.addOption("--sponsorblock-mark", SPONSOR_CATEGORIES)
            SponsorBlockMode.OFF -> {}
        }
        // Chapters go in a subfolder, so the full file is still the only one at the top.
        val split = splitChapters && trim == null
        if (split) {
            req.addOption("--split-chapters")
            req.addOption("-o", "chapter:$CHAPTER_DIR/%(title).100B - %(section_number)03d %(section_title).100B.%(ext)s")
        }

        when (item.mediaType) {
            MediaType.VIDEO -> {
                if (item.container.isNotEmpty()) req.addOption("--merge-output-format", item.container)
                if (item.subtitleLang.isNotEmpty()) {
                    req.addOption("--sub-langs", item.subtitleLang)
                    req.addOption("--write-subs")
                    req.addOption("--write-auto-subs")
                    if (item.subtitleMode == SubtitleMode.SRT.name) req.addOption("--convert-subs", "srt")
                    else req.addOption("--embed-subs")
                }
            }
            MediaType.AUDIO -> {
                if (item.audioFormat.isNotEmpty()) {
                    req.addOption("-x")
                    req.addOption("--audio-format", item.audioFormat)
                    if (item.audioBitrate > 0) req.addOption("--audio-quality", "${item.audioBitrate}K")
                }
                if (item.embedCover) {
                    req.addOption("--embed-thumbnail")
                    req.addOption("--convert-thumbnails", "jpg")
                }
                item.metaTitle?.takeIf { it.isNotBlank() }?.let {
                    req.addCommands(listOf("--replace-in-metadata", "title", "^.*$", escapeReplacement(it)))
                }
                item.metaArtist?.takeIf { it.isNotBlank() }?.let {
                    req.addOption("--parse-metadata", "%(uploader|)s:%(artist)s")
                    req.addCommands(listOf("--replace-in-metadata", "artist", "^.*$", escapeReplacement(it)))
                }
            }
        }

        if (useAria2c) {
            req.addOption("--downloader", "libaria2c.so")
            req.addOption("--external-downloader-args", "aria2c:-x 8 -s 8 -k 1M")
        } else {
            req.addOption("-N", 4)
        }

        val cookies = accounts.cookieFileFor(item.url, processId)?.also { req.addOption("--cookies", it.absolutePath) }

        val parser = ProgressParser(item.estimatedBytes)
        val log = StringBuilder()
        var lastEmit = 0L
        try {
            val res = YoutubeDL.execute(req, processId, true) { pct, _, line ->
                if (log.length < 64_000) log.append(line).append('\n')
                val snap = parser.onLine(line, pct) ?: return@execute
                val now = System.nanoTime()
                if (snap.processing || now - lastEmit > TimeUnit.MILLISECONDS.toNanos(400)) {
                    lastEmit = now
                    onProgress(snap)
                }
            }
            val all = log.toString() + res.out
            val file = findOutput(workDir) ?: throw EngineException("The download finished but no file was written.", all)
            DownloadResult(file, all, extras(item, workDir, split))
        } catch (e: YoutubeDL.CanceledException) {
            throw EngineException("Canceled", log.toString(), canceled = true)
        } catch (e: EngineException) {
            throw e
        } catch (e: Exception) {
            val msg = e.message ?: "Failed"
            val text = (log.toString() + "\n" + msg).trim()
            // The video itself is fine if only the tagging step broke: keep it instead of failing.
            val kept = if (failedWhileTagging(log.toString(), msg)) findOutput(workDir) else null
            if (kept != null) return@withContext DownloadResult(kept, "$text\n[haul] Saved without tags.", extras(item, workDir, split))
            throw EngineException(msg, text)
        } finally {
            cookies?.delete()
        }
    }

    /**
     * Cuts [range] out of [input] into [output] with the bundled FFmpeg. Returns true for exact cuts,
     * false if only a stream copy worked (cuts at the nearest keyframe).
     */
    suspend fun trimFile(input: File, output: File, range: TrimRange, audio: Boolean): Boolean = withContext(Dispatchers.IO) {
        if (!ensureReady()) throw EngineException("The download engine could not start.", "")
        val attempts = Trim.ffmpegAttempts(input.absolutePath, output.absolutePath, range, audio)
        var log = ""
        attempts.forEachIndexed { i, args ->
            output.delete()
            val (code, text) = runFfmpeg(args)
            if (code == 0 && output.length() > 0) return@withContext i < attempts.lastIndex
            log = text
        }
        output.delete()
        throw EngineException("FFmpeg couldn't cut this file.", log.takeLast(4000))
    }

    private fun runFfmpeg(args: List<String>): Pair<Int, String> {
        val bin = File(context.applicationInfo.nativeLibraryDir, "libffmpeg.so")
        val packages = File(File(context.noBackupFilesDir, YoutubeDL.baseName), "packages")
        val pb = ProcessBuilder(listOf(bin.absolutePath) + args).redirectErrorStream(true)
        pb.environment()["LD_LIBRARY_PATH"] = listOf("python", "ffmpeg").joinToString(":") { File(packages, "$it/usr/lib").absolutePath }
        val p = pb.start()
        val text = p.inputStream.bufferedReader().readText()
        return p.waitFor() to text
    }

    /** Updates yt-dlp from its own GitHub releases. Returns the new version or null if already current. */
    suspend fun update(channel: Channel): String? = updateLock.withLock {
        withContext(Dispatchers.IO) {
            if (!ensureReady()) throw EngineException("The download engine could not start.", "")
            val ch = if (channel == Channel.NIGHTLY) YoutubeDL.UpdateChannel.NIGHTLY else YoutubeDL.UpdateChannel.STABLE
            val status = YoutubeDL.updateYoutubeDL(context, ch)
            if (status == YoutubeDL.UpdateStatus.DONE) version() else null
        }
    }

    /** Puts back the yt-dlp that shipped inside the APK. */
    suspend fun restoreBundled(): String? = updateLock.withLock {
        withContext(Dispatchers.IO) {
            val dir = File(File(context.noBackupFilesDir, YoutubeDL.baseName), YoutubeDL.ytdlpDirName)
            dir.deleteRecursively()
            context.getSharedPreferences("youtubedl-android", Context.MODE_PRIVATE).edit()
                .remove("dlpVersion").remove("dlpVersionName").apply()
            YoutubeDL.init_ytdlp(context, dir)
            runVersion()
        }
    }

    /** Version strings of the other bundled parts, for the engine screen. */
    suspend fun partVersions(): Map<String, String> = withContext(Dispatchers.IO) {
        val out = LinkedHashMap<String, String>()
        val bin = File(context.applicationInfo.nativeLibraryDir)
        val packages = File(File(context.noBackupFilesDir, YoutubeDL.baseName), "packages")
        val env = mapOf(
            "LD_LIBRARY_PATH" to listOf("python", "ffmpeg", "aria2c").joinToString(":") { File(packages, "$it/usr/lib").absolutePath },
            "PYTHONHOME" to File(packages, "python/usr").absolutePath,
            "HOME" to File(packages, "python/usr").absolutePath,
        )
        out["FFmpeg"] = runTool(File(bin, "libffmpeg.so"), listOf("-version"), env)
            ?.lineSequence()?.firstOrNull()?.let { Regex("""ffmpeg version (\S+)""").find(it)?.groupValues?.get(1) }
            ?: "Bundled"
        out["Python runtime"] = runTool(File(bin, "libpython.so"), listOf("--version"), env)
            ?.trim()?.removePrefix("Python ")?.takeIf { it.isNotEmpty() } ?: "Bundled"
        out["JavaScript runtime"] = if (File(bin, "libqjs.so").exists()) "QuickJS (bundled)" else "Not bundled"
        out
    }

    private fun runTool(exe: File, args: List<String>, env: Map<String, String>): String? = runCatching {
        if (!exe.exists()) return null
        val pb = ProcessBuilder(listOf(exe.absolutePath) + args).redirectErrorStream(true)
        pb.environment().putAll(env)
        val p = pb.start()
        val text = p.inputStream.bufferedReader().readText()
        p.waitFor(5, TimeUnit.SECONDS)
        text
    }.getOrNull()

    private fun extras(item: DownloadEntity, workDir: File, split: Boolean): List<File> {
        val subs = if (item.subtitleMode == SubtitleMode.SRT.name) {
            workDir.listFiles()?.filter { it.isFile && it.extension.lowercase() in SUBTITLE_EXTS }.orEmpty()
        } else emptyList()
        val chapters = if (split) {
            File(workDir, CHAPTER_DIR).listFiles()?.filter { it.isFile && !it.name.contains(".part") }?.sortedBy { it.name }.orEmpty()
        } else emptyList()
        return subs + chapters
    }

    private fun findOutput(dir: File): File? {
        val skip = setOf("part", "ytdl", "jpg", "jpeg", "png", "webp", "json", "temp", "tmp") + SUBTITLE_EXTS
        return dir.listFiles()
            ?.filter { it.isFile && it.extension.lowercase() !in skip && !it.name.contains(".part") && !it.name.contains(".temp.") }
            // A ".unknown_video" left by an older attempt loses to the properly named file.
            ?.maxWithOrNull(compareBy<File>({ it.extension.lowercase() != "unknown_video" }, { it.length() }))
    }

    /** QuickJS, built from quickjs-ng into the APK, lets yt-dlp solve YouTube's JavaScript challenges. */
    private fun addJsRuntime(req: YoutubeDLRequest) {
        val qjs = File(context.applicationInfo.nativeLibraryDir, "libqjs.so")
        if (qjs.exists()) req.addOption("--js-runtimes", "quickjs:${qjs.absolutePath}")
    }

    private fun escapeReplacement(s: String): String = s.replace("\\", "\\\\")

    companion object {
        private const val TAG = "YtDlp"
        private val SUBTITLE_EXTS = setOf("srt", "vtt", "ass", "ttml", "srv3", "json3")
        private const val CHAPTER_DIR = "chapters"

        /** File name: title, then a short id. Long ids (whole query strings on unknown sites) are cut. */
        const val OUTPUT_TEMPLATE = "%(title).150B [%(id).60B].%(ext)s"

        /**
         * Unknown sites give ids like "123?token=…&lang=en-1"; keep "123-1". Files whose type yt-dlp
         * can't tell (".unknown_video") are rewrapped as MP4, or FFmpeg can't tag them.
         */
        val SAFE_NAME_ARGS = listOf(
            "--replace-in-metadata", "id", """\?.*?(-\d+)?$""", "\\1",
            "--remux-video", "unknown_video>mp4",
        )

        /** True when yt-dlp failed only while writing tags or the cover, after the file was complete. */
        fun failedWhileTagging(log: String, error: String): Boolean {
            if (!error.contains("Postprocessing", ignoreCase = true) && !log.contains("ERROR: Postprocessing")) return false
            val lastStep = log.lineSequence().lastOrNull { it.startsWith("[") && !it.startsWith("[download]") && !it.startsWith("[haul]") }
                ?: return false
            return lastStep.startsWith("[Metadata]") || lastStep.startsWith("[EmbedThumbnail]")
        }

        /** Sponsors, self-promotion, "like and subscribe" reminders and the non-music parts of music videos. */
        const val SPONSOR_CATEGORIES = "sponsor,selfpromo,interaction,music_offtopic"

        /** yt-dlp release names look like "yt-dlp 2026.10.09"; keep the version only. */
        fun normaliseVersion(v: String): String = v.trim().removePrefix("yt-dlp").trim().ifEmpty { v }
    }
}
