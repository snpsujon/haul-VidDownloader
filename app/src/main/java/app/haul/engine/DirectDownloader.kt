package app.haul.engine

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URI
import java.net.UnknownHostException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.coroutineContext

/**
 * Downloads a plain file over several connections at once, like the PC helper. Pieces are written
 * into one partial file in [workDir], and what's done is saved in a small state file, so pausing,
 * a dropped connection or the app being closed all resume where they stopped.
 *
 * Plain Java networking only, so it runs (and is tested) on any JVM.
 */
class DirectDownloader(private val userAgent: String = DEFAULT_UA) {

    private val canceled = ConcurrentHashMap<String, AtomicBoolean>()
    private val open = ConcurrentHashMap<String, MutableSet<HttpURLConnection>>()

    /** Stops [processId]. The partial file and its state stay, so it can resume later. */
    fun cancel(processId: String): Boolean {
        val flag = canceled[processId] ?: return false
        flag.set(true)
        open[processId]?.toList()?.forEach { runCatching { it.disconnect() } }
        return true
    }

    /** A quick look: true when [url] answers with a file rather than a web page or an error. */
    suspend fun looksLikeFile(url: String): Boolean = withContext(Dispatchers.IO) {
        runCatching {
            val c = URI(DirectLinks.clean(url)).toURL().openConnection() as HttpURLConnection
            try {
                c.instanceFollowRedirects = true
                c.connectTimeout = 15_000
                c.readTimeout = 15_000
                c.setRequestProperty("User-Agent", userAgent)
                c.setRequestProperty("Range", "bytes=0-0")
                c.responseCode in 200..299 && !DirectLinks.isWebPage(c.contentType)
            } finally {
                c.disconnect()
            }
        }.getOrDefault(false)
    }

    /** Returns the finished file, inside [workDir]. */
    suspend fun download(
        rawUrl: String,
        workDir: File,
        processId: String,
        onProgress: (ProgressSnapshot) -> Unit,
    ): File = withContext(Dispatchers.IO) {
        val flag = AtomicBoolean(false)
        canceled[processId] = flag
        open[processId] = ConcurrentHashMap.newKeySet()
        try {
            run(DirectLinks.clean(rawUrl), workDir, processId, flag, onProgress)
        } finally {
            canceled.remove(processId)
            open.remove(processId)
        }
    }

    private suspend fun run(url: String, workDir: File, pid: String, flag: AtomicBoolean, onProgress: (ProgressSnapshot) -> Unit): File {
        workDir.mkdirs()
        val stateFile = File(workDir, STATE_NAME)
        val probe = probe(url, pid, flag)
        val old = runCatching { DirectState.fromJson(stateFile.readText()) }.getOrNull()
        val partFile = File(workDir, PART_NAME)
        val state0 = if (old != null && old.url == url && partFile.exists() && old.matches(probe.size, probe.etag, probe.lastModified)) {
            old
        } else {
            partFile.delete()
            DirectState.fresh(url, probe.name, probe.size, probe.etag, probe.lastModified, probe.ranges)
        }
        // A resumed download whose server now refuses means the link expired.
        val resuming = state0.downloaded > 0
        if (state0.size > 0) RandomAccessFile(partFile, "rw").use { if (it.length() != state0.size) it.setLength(state0.size) }
        else partFile.delete()
        stateFile.writeText(state0.toJson())

        val done = state0.parts.map { AtomicLong(it.done) }
        fun snapshotState() = state0.copy(parts = state0.parts.mapIndexed { i, p -> p.copy(done = done[i].get()) })
        val total = state0.size

        coroutineScope {
            val reporter = launch {
                var lastBytes = done.sumOf { it.get() }
                var lastAt = System.nanoTime()
                var speed = 0L
                while (isActive) {
                    delay(500)
                    val now = System.nanoTime()
                    val bytes = done.sumOf { it.get() }
                    val inst = ((bytes - lastBytes) * 1_000_000_000L / (now - lastAt).coerceAtLeast(1))
                    speed = if (speed == 0L) inst else (speed * 7 + inst * 3) / 10
                    lastBytes = bytes; lastAt = now
                    val eta = if (total > 0 && speed > 0) (total - bytes) / speed else -1
                    val p = if (total > 0) (bytes.toFloat() / total).coerceIn(0f, 1f) else 0f
                    onProgress(ProgressSnapshot(p, bytes, total, speed, eta, false))
                    if (state0.ranges) runCatching { stateFile.writeText(snapshotState().toJson()) }
                }
            }
            try {
                state0.parts.mapIndexed { i, part ->
                    async { fetchPart(url, partFile, part, done[i], state0.ranges, pid, flag, resuming) }
                }.awaitAll()
            } catch (e: Throwable) {
                if (state0.ranges) runCatching { stateFile.writeText(snapshotState().toJson()) }
                throw if (flag.get()) EngineException("Canceled", "", canceled = true) else e
            } finally {
                reporter.cancel()
            }
        }
        if (flag.get()) throw EngineException("Canceled", "", canceled = true)
        val bytes = done.sumOf { it.get() }
        if (total > 0 && bytes < total) throw EngineException("The download stopped early.", "ERROR: connection reset before the end of the file")
        onProgress(ProgressSnapshot(1f, bytes, if (total > 0) total else bytes, 0, 0, true))

        val target = unique(workDir, state0.name)
        if (!partFile.renameTo(target)) {
            partFile.copyTo(target, overwrite = true)
            partFile.delete()
        }
        stateFile.delete()
        return target
    }

    private data class Probe(val name: String, val size: Long, val ranges: Boolean, val etag: String, val lastModified: String)

    /** Asks for the first byte to learn the size, name and whether the server can send pieces. */
    private suspend fun probe(url: String, pid: String, flag: AtomicBoolean): Probe {
        var attempt = 0
        while (true) {
            coroutineContext.ensureActive()
            if (flag.get()) throw EngineException("Canceled", "", canceled = true)
            val c = connect(url, pid, "bytes=0-0")
            try {
                val code = c.responseCode
                if (code == 416) {
                    // An empty file, or a server that dislikes the range: ask for it whole.
                    return probeWhole(url, pid)
                }
                if (code >= 400) httpError(code, false)
                val type = c.contentType
                if (DirectLinks.isWebPage(type)) throw EngineException(WEB_PAGE, "ERROR: $WEB_PAGE Unsupported URL: $url")
                val ranges = code == 206
                val size = if (ranges) {
                    c.getHeaderField("Content-Range")?.substringAfterLast('/')?.trim()?.toLongOrNull() ?: 0L
                } else c.contentLengthLong.coerceAtLeast(0)
                val name = DirectLinks.fileName(c.getHeaderField("Content-Disposition"), c.url.toString(), type)
                return Probe(name, size, ranges && size > 0, c.getHeaderField("ETag").orEmpty(), c.getHeaderField("Last-Modified").orEmpty())
            } catch (e: IOException) {
                if (flag.get()) throw EngineException("Canceled", "", canceled = true)
                if (++attempt > RETRIES) throw networkError(e)
                delay(backoff(attempt))
            } finally {
                release(pid, c)
            }
        }
    }

    private fun probeWhole(url: String, pid: String): Probe {
        val c = connect(url, pid, null)
        try {
            val code = c.responseCode
            if (code >= 400) httpError(code, false)
            val type = c.contentType
            if (DirectLinks.isWebPage(type)) throw EngineException(WEB_PAGE, "ERROR: $WEB_PAGE Unsupported URL: $url")
            val name = DirectLinks.fileName(c.getHeaderField("Content-Disposition"), c.url.toString(), type)
            return Probe(name, c.contentLengthLong.coerceAtLeast(0), false, "", "")
        } finally {
            release(pid, c)
        }
    }

    private suspend fun fetchPart(
        url: String, file: File, part: DirectState.Part, done: AtomicLong, ranged: Boolean,
        pid: String, flag: AtomicBoolean, resuming: Boolean,
    ) {
        var attempt = 0
        val length = if (part.end >= 0) part.end - part.start + 1 else -1
        while (true) {
            coroutineContext.ensureActive()
            if (flag.get()) return
            if (length >= 0 && done.get() >= length) return
            // Without ranges a broken download has to start again from the top.
            if (!ranged) done.set(0)
            val from = part.start + done.get()
            val c = connect(url, pid, if (ranged) "bytes=$from-${part.end}" else null)
            var progressed = false
            try {
                val code = c.responseCode
                if (code >= 400) httpError(code, resuming || done.get() > 0)
                if (ranged && code != 206) throw EngineException("The server stopped sending pieces of this file.", "ERROR: HTTP Error $code: server ignored the range request")
                RandomAccessFile(file, "rw").use { raf ->
                    if (!ranged) raf.setLength(0)
                    raf.seek(from)
                    c.inputStream.use { input ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            if (flag.get()) return
                            coroutineContext.ensureActive()
                            var n = input.read(buf)
                            if (n < 0) break
                            if (length >= 0) n = minOf(n.toLong(), length - done.get()).toInt()
                            if (n <= 0) break
                            raf.write(buf, 0, n)
                            done.addAndGet(n.toLong())
                            progressed = true
                        }
                    }
                }
                if (length < 0 || done.get() >= length) return
                throw IOException("connection reset before the end of the piece")
            } catch (e: IOException) {
                if (flag.get()) return
                if (progressed) attempt = 0
                if (++attempt > RETRIES) throw networkError(e)
                delay(backoff(attempt))
            } finally {
                release(pid, c)
            }
        }
    }

    private fun connect(url: String, pid: String, range: String?): HttpURLConnection {
        val c = URI(url).toURL().openConnection() as HttpURLConnection
        c.instanceFollowRedirects = true
        c.connectTimeout = 20_000
        c.readTimeout = 30_000
        c.setRequestProperty("User-Agent", userAgent)
        c.setRequestProperty("Accept-Encoding", "identity")
        if (range != null) c.setRequestProperty("Range", range)
        open[pid]?.add(c)
        return c
    }

    private fun release(pid: String, c: HttpURLConnection) {
        open[pid]?.remove(c)
        runCatching { c.disconnect() }
    }

    private fun httpError(code: Int, resuming: Boolean): Nothing {
        if (resuming && (code == 403 || code == 410)) {
            throw EngineException("The link expired.", "ERROR: HTTP Error $code: The link expired. Get a fresh link from the page and try again.")
        }
        if (code == 429 || code >= 500) throw IOException("HTTP Error $code")
        throw EngineException("The server refused this file (HTTP $code).", "ERROR: HTTP Error $code: Unable to download the file")
    }

    /** Words in the log that the error cards and automatic retries understand. */
    private fun networkError(e: IOException): EngineException {
        val what = when (e) {
            is SocketTimeoutException -> "timed out"
            is UnknownHostException -> "failed to resolve"
            else -> if (e.message?.startsWith("HTTP Error") == true) e.message!!.lowercase() else "connection reset"
        }
        return EngineException("The connection dropped.", "ERROR: $what (${e.message ?: e.javaClass.simpleName})")
    }

    private fun backoff(attempt: Int): Long = (1000L shl (attempt - 1).coerceAtMost(4)).coerceAtMost(16_000)

    private fun unique(dir: File, name: String): File {
        var f = File(dir, name)
        if (!f.exists()) return f
        val base = name.substringBeforeLast('.', name)
        val ext = name.substringAfterLast('.', "").let { if (it.isEmpty() || it == name) "" else ".$it" }
        var i = 2
        while (f.exists()) f = File(dir, "$base ($i)$ext").also { i++ }
        return f
    }

    companion object {
        const val STATE_NAME = "direct.state.json"
        const val PART_NAME = "direct.part"
        private const val RETRIES = 5
        private const val WEB_PAGE = "That link opens a web page, not a file."
        private const val DEFAULT_UA =
            "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36"
    }
}
