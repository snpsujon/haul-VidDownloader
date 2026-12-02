package app.haul.download

import android.os.Build
import android.util.Log
import app.haul.BuildConfig
import app.haul.data.DownloadEntity
import app.haul.data.MediaType
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * Failure reports. Two ways in:
 * - automatic (Settings → Send failure reports, off by default): when a download fails for good,
 *   its link, the error line and the app and yt-dlp versions go to the website's /api/reports;
 * - by hand: "Send report" on a failed download in the Queue sends the same plus the person's
 *   note, an optional email for a reply and the end of the log ([manual] = true).
 * The admin page's Failures view shows both, with reports people sent listed as new until marked done.
 */
object FailureReports {
    private const val TAG = "FailureReports"

    private val configured: Boolean get() = !BuildConfig.WEBSITE_URL.contains("example.com")

    /** Returns true when the website took the report. */
    suspend fun send(
        item: DownloadEntity,
        error: String,
        ytdlp: String?,
        manual: Boolean = false,
        note: String? = null,
        email: String? = null,
        log: String? = null,
    ): Boolean = withContext(Dispatchers.IO) {
        if (!configured || (error.isBlank() && !manual)) return@withContext false
        val body = JSONObject()
            .put("source", "app")
            .put("version", BuildConfig.VERSION_NAME)
            .put("ytdlp", ytdlp)
            .put("platform", "Android ${Build.VERSION.RELEASE} · ${Build.MANUFACTURER} ${Build.MODEL}".take(60))
            .put("url", item.url)
            .put("mode", if (item.mediaType == MediaType.AUDIO) "audio" else "video")
            .put(
                "options",
                JSONObject()
                    .put("quality", item.formatLabel.take(40))
                    .put("container", item.container)
                    .put("audioFormat", item.audioFormat)
                    .put("clip", item.trim.isNotEmpty())
                    .put("subs", item.subtitleLang.isNotEmpty()),
            )
            .put("error", error.ifBlank { "No error message" }.take(1000))
        if (manual) {
            body.put("manual", true)
            note?.trim()?.takeIf { it.isNotEmpty() }?.let { body.put("note", it.take(1000)) }
            email?.trim()?.takeIf { it.isNotEmpty() }?.let { body.put("email", it.take(200)) }
            log?.takeIf { it.isNotBlank() }?.let { body.put("log", it.takeLast(8000)) }
        }
        runCatching {
            val conn = URL(BuildConfig.WEBSITE_URL.trimEnd('/') + "/api/reports").openConnection() as HttpURLConnection
            try {
                conn.requestMethod = "POST"
                conn.connectTimeout = 15_000
                conn.readTimeout = 15_000
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.setRequestProperty("User-Agent", "Haul-Android/${BuildConfig.VERSION_NAME}")
                conn.outputStream.use { it.write(body.toString().toByteArray()) }
                conn.responseCode in 200..299
            } finally {
                conn.disconnect()
            }
        }.onFailure { Log.w(TAG, "couldn't send a failure report", it) }.getOrDefault(false)
    }
}
