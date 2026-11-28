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
 * Opt-in failure reports (Settings → Send failure reports). When a download fails for good, its
 * link, the error line and the app and yt-dlp versions go to the website's /api/reports, so the
 * admin page shows which sites broke. Nothing else is sent, and nothing is sent when it's off.
 */
object FailureReports {
    private const val TAG = "FailureReports"

    private val configured: Boolean get() = !BuildConfig.WEBSITE_URL.contains("example.com")

    suspend fun send(item: DownloadEntity, error: String, ytdlp: String?) = withContext(Dispatchers.IO) {
        if (!configured || error.isBlank()) return@withContext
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
            .put("error", error.take(1000))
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
                conn.responseCode
            } finally {
                conn.disconnect()
            }
        }.onFailure { Log.w(TAG, "couldn't send a failure report", it) }
    }
}
