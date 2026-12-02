package app.haul.engine

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.net.URLDecoder

/**
 * Plain-file downloads ("direct"), the phone's version of the PC helper's own downloader.
 * Everything here is pure Kotlin so it can be unit tested on the JVM.
 */
object DirectLinks {
    /** Queue rows with this format selector are downloaded by [DirectDownloader], not yt-dlp. */
    const val SELECTOR = "haul:direct"

    /** Connections per file, and the smallest piece worth its own connection. */
    const val MAX_PARTS = 8
    const val MIN_PART = 1L shl 20

    private val FILE_EXT = setOf(
        "zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "exe", "msi", "dmg", "pkg", "deb", "rpm",
        "appimage", "apk", "apks", "xapk", "aab", "iso", "img", "bin", "pdf", "epub", "mobi", "doc", "docx",
        "xls", "xlsx", "ppt", "pptx", "csv", "txt", "jpg", "jpeg", "png", "gif", "webp", "svg", "psd",
        "mp4", "m4v", "mkv", "webm", "mov", "avi", "flv", "wmv", "mp3", "m4a", "aac", "ogg", "opus", "flac",
        "wav", "torrent",
    )
    private val AUDIO_EXT = setOf("mp3", "m4a", "aac", "ogg", "opus", "flac", "wav")

    fun isDirect(selector: String) = selector == SELECTOR

    /** The file extension at the end of the link's path, lower case, or "". */
    fun extensionOf(url: String): String {
        val path = runCatching { URI(url).rawPath }.getOrNull() ?: return ""
        val last = path.substringAfterLast('/')
        if (!last.contains('.')) return ""
        return last.substringAfterLast('.').lowercase()
    }

    /** Links that point straight at a file (a .zip, .apk, .mp4…). Streams (.m3u8) stay with yt-dlp. */
    fun isDirectFile(url: String): Boolean {
        if (!url.startsWith("http://", true) && !url.startsWith("https://", true)) return false
        return extensionOf(url) in FILE_EXT
    }

    fun isAudio(url: String) = extensionOf(url) in AUDIO_EXT

    /** The label shown in the queue, like "ZIP FILE". */
    fun label(url: String): String = extensionOf(url).takeIf { it.isNotEmpty() }?.let { "${it.uppercase()} FILE" } ?: "FILE"

    /** yt-dlp errors after which the link is worth one try as a plain file. */
    fun ytDlpGaveUp(log: String): Boolean {
        val l = log.lowercase()
        return "unsupported url" in l || "no video formats found" in l || "no media found" in l
    }

    /** Facebook and Instagram links name a piece of the file with bytestart/byteend; drop them to get all of it. */
    fun clean(url: String): String {
        val uri = runCatching { URI(url) }.getOrNull() ?: return url
        val host = uri.host?.lowercase() ?: return url
        if (!(host.endsWith("fbcdn.net") || host.endsWith("cdninstagram.com"))) return url
        val q = uri.rawQuery ?: return url
        val kept = q.split('&').filter {
            val k = it.substringBefore('=')
            k != "bytestart" && k != "byteend"
        }
        val base = url.substringBefore('?')
        val frag = uri.rawFragment?.let { "#$it" }.orEmpty()
        return if (kept.isEmpty()) base + frag else base + "?" + kept.joinToString("&") + frag
    }

    /** Splits [size] bytes into up to [maxParts] ranges (inclusive ends), none smaller than [minPart]. */
    fun splitRanges(size: Long, maxParts: Int = MAX_PARTS, minPart: Long = MIN_PART): List<LongRange> {
        if (size <= 0) return emptyList()
        val n = (size / minPart).coerceIn(1, maxParts.toLong()).toInt()
        val step = size / n
        return (0 until n).map { i ->
            val start = i * step
            val end = if (i == n - 1) size - 1 else start + step - 1
            start..end
        }
    }

    /** The file name to save as: the server's suggested name, else the link's, with an extension. */
    fun fileName(contentDisposition: String?, url: String, contentType: String?): String {
        var name = contentDisposition?.let { fromDisposition(it) }.orEmpty()
        if (name.isBlank()) {
            val path = runCatching { URI(url).rawPath }.getOrNull().orEmpty()
            name = runCatching { URLDecoder.decode(path.substringAfterLast('/'), "UTF-8") }.getOrDefault("")
        }
        name = safe(name)
        if (name.isBlank()) name = "download"
        if (!name.substringAfterLast('/').contains('.') || name.endsWith(".")) {
            extensionFor(contentType)?.let { name = name.trimEnd('.') + "." + it }
        }
        return name
    }

    private fun fromDisposition(cd: String): String? {
        Regex("""filename\*\s*=\s*(?:[\w-]+)'[^']*'([^;]+)""", RegexOption.IGNORE_CASE).find(cd)?.let {
            return runCatching { URLDecoder.decode(it.groupValues[1].trim().trim('"'), "UTF-8") }.getOrNull()
        }
        Regex("""filename\s*=\s*"([^"]*)"""", RegexOption.IGNORE_CASE).find(cd)?.let { return it.groupValues[1] }
        Regex("""filename\s*=\s*([^;]+)""", RegexOption.IGNORE_CASE).find(cd)?.let { return it.groupValues[1].trim() }
        return null
    }

    /** Makes a name safe for Android's storage: no folders, no reserved characters, not too long. */
    fun safe(name: String): String {
        var n = name.substringAfterLast('/').substringAfterLast('\\')
            .replace(Regex("""[\u0000-\u001f<>:"|?*]"""), "_").trim().trim('.')
        if (n.length > 150) {
            val ext = n.substringAfterLast('.', "").takeIf { it.length in 1..8 }
            n = if (ext != null) n.dropLast(ext.length + 1).take(150 - ext.length - 1) + "." + ext else n.take(150)
        }
        return n
    }

    fun extensionFor(contentType: String?): String? = when (contentType?.substringBefore(';')?.trim()?.lowercase()) {
        "video/mp4" -> "mp4"
        "video/webm" -> "webm"
        "video/x-matroska" -> "mkv"
        "video/quicktime" -> "mov"
        "audio/mpeg" -> "mp3"
        "audio/mp4", "audio/x-m4a" -> "m4a"
        "audio/ogg" -> "ogg"
        "audio/flac" -> "flac"
        "application/pdf" -> "pdf"
        "application/zip" -> "zip"
        "application/vnd.android.package-archive" -> "apk"
        "image/jpeg" -> "jpg"
        "image/png" -> "png"
        "image/gif" -> "gif"
        "image/webp" -> "webp"
        "text/plain" -> "txt"
        else -> null
    }

    fun isWebPage(contentType: String?): Boolean {
        val t = contentType?.substringBefore(';')?.trim()?.lowercase() ?: return false
        return t == "text/html" || t == "application/xhtml+xml"
    }
}

/**
 * What a direct download has so far, saved next to the partial file so a pause, a dropped
 * connection or the app being closed picks up where it stopped.
 * [size] is 0 when the server didn't say; then there's one part and it can't resume.
 */
data class DirectState(
    val url: String,
    val name: String,
    val size: Long,
    val etag: String,
    val lastModified: String,
    val ranges: Boolean,
    val parts: List<Part>,
) {
    data class Part(val start: Long, val end: Long, val done: Long)

    val downloaded: Long get() = parts.sumOf { it.done }

    /** Still the same file on the server? */
    fun matches(size: Long, etag: String, lastModified: String): Boolean =
        this.size == size && size > 0 && ranges &&
            (this.etag.isEmpty() || etag.isEmpty() || this.etag == etag) &&
            (this.lastModified.isEmpty() || lastModified.isEmpty() || this.lastModified == lastModified)

    fun toJson(): String = JSONObject()
        .put("url", url).put("name", name).put("size", size).put("etag", etag)
        .put("lastModified", lastModified).put("ranges", ranges)
        .put("parts", JSONArray().apply { parts.forEach { put(JSONArray().put(it.start).put(it.end).put(it.done)) } })
        .toString()

    companion object {
        fun fromJson(s: String): DirectState? = runCatching {
            val o = JSONObject(s)
            val arr = o.getJSONArray("parts")
            DirectState(
                url = o.getString("url"),
                name = o.getString("name"),
                size = o.getLong("size"),
                etag = o.optString("etag"),
                lastModified = o.optString("lastModified"),
                ranges = o.optBoolean("ranges"),
                parts = (0 until arr.length()).map { i ->
                    val p = arr.getJSONArray(i)
                    Part(p.getLong(0), p.getLong(1), p.getLong(2))
                },
            )
        }.getOrNull()

        fun fresh(url: String, name: String, size: Long, etag: String, lastModified: String, ranges: Boolean): DirectState {
            val parts = if (ranges && size > 0) DirectLinks.splitRanges(size).map { Part(it.first, it.last, 0) }
            else listOf(Part(0, if (size > 0) size - 1 else -1, 0))
            return DirectState(url, name, size, etag, lastModified, ranges && size > 0, parts)
        }
    }
}
