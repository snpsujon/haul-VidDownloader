package app.haul.download

import android.content.Context
import android.os.Build
import android.util.Log
import app.haul.BuildConfig
import app.haul.data.DownloadEntity
import app.haul.data.MediaType
import app.haul.engine.MediaInfo
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID

/**
 * Anonymous usage stats (Settings → Send anonymous usage stats, on by default). When the app is
 * opened, at most every [MIN_GAP_MS], it sends the website's /api/usage a random install ID made
 * here (not a device ID), the app and Android versions, phone model, CPU type and language, plus
 * how many downloads it made since the last ping, counted per site name, video or audio, quality
 * and whether they worked. Never links, titles, file names or accounts. Counts wait on the phone
 * until a ping goes through; turning the setting off deletes them.
 */
object UsageStats {
    private const val TAG = "UsageStats"
    private const val PREFS = "usage_stats"
    private const val MIN_GAP_MS = 3 * 60 * 60 * 1000L
    private val lock = Mutex()

    private val configured: Boolean get() = !BuildConfig.WEBSITE_URL.contains("example.com")

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** The random ID this install sends; shown in Settings so a person can ask for its stats to be deleted. */
    fun installId(context: Context): String {
        val p = prefs(context)
        p.getString("install_id", null)?.let { return it }
        val id = UUID.randomUUID().toString()
        p.edit().putString("install_id", id).apply()
        return id
    }

    /** Counts one finished or failed download. Call only while the setting is on. */
    suspend fun record(context: Context, item: DownloadEntity, ok: Boolean) = lock.withLock {
        withContext(Dispatchers.IO) {
            val p = prefs(context)
            val pending = runCatching { JSONObject(p.getString("pending", "{}") ?: "{}") }.getOrDefault(JSONObject())
            if (pending.length() > 250) return@withContext   // offline for a long time: stop growing
            val site = MediaInfo.hostOf(item.url).lowercase(Locale.ROOT).take(100)
            val kind = if (item.mediaType == MediaType.AUDIO) "audio" else "video"
            val key = listOf(today(), site, kind, quality(item), if (ok) "1" else "0").joinToString("|")
            pending.put(key, pending.optInt(key) + 1)
            p.edit().putString("pending", pending.toString()).apply()
        }
    }

    /** Sends a ping if the last one was long enough ago (or [force]). Safe to call often. */
    suspend fun ping(context: Context, force: Boolean = false) = lock.withLock {
        withContext(Dispatchers.IO) {
            if (!configured) return@withContext
            val p = prefs(context)
            val now = System.currentTimeMillis()
            if (!force && now - p.getLong("last_ping", 0) < MIN_GAP_MS && p.getString("last_day", "") == today()) return@withContext
            val pending = runCatching { JSONObject(p.getString("pending", "{}") ?: "{}") }.getOrDefault(JSONObject())
            val downloads = JSONArray()
            pending.keys().forEach { key ->
                val parts = key.split("|")
                if (parts.size == 5) {
                    downloads.put(
                        JSONObject().put("day", parts[0]).put("site", parts[1].ifBlank { "?" }).put("kind", parts[2])
                            .put("quality", parts[3].ifBlank { JSONObject.NULL }).put("ok", parts[4] == "1")
                            .put("n", pending.optInt(key).coerceIn(1, 1000)),
                    )
                }
            }
            val body = JSONObject()
                .put("source", "app")
                .put("id", installId(context))
                .put("version", BuildConfig.VERSION_NAME)
                .put("os", "Android ${Build.VERSION.RELEASE}".take(40))
                .put("model", "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}".take(60))
                .put("cpu", (Build.SUPPORTED_ABIS.firstOrNull() ?: "").take(30))
                .put("lang", Locale.getDefault().toLanguageTag().take(12))
                .put("downloads", downloads)
            val code = runCatching {
                val conn = URL(BuildConfig.WEBSITE_URL.trimEnd('/') + "/api/usage").openConnection() as HttpURLConnection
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
            }.onFailure { Log.w(TAG, "couldn't send usage stats", it) }.getOrNull() ?: return@withContext
            if (code in 200..299 || code == 422) {
                // Sent (or refused as malformed, which retrying won't fix): forget the counts that went.
                val left = runCatching { JSONObject(p.getString("pending", "{}") ?: "{}") }.getOrDefault(JSONObject())
                pending.keys().forEach { k ->
                    val rest = left.optInt(k) - pending.optInt(k)
                    if (rest > 0) left.put(k, rest) else left.remove(k)
                }
                p.edit().putString("pending", left.toString()).putLong("last_ping", now).putString("last_day", today()).apply()
            }
        }
    }

    /** Turning the setting off: drop counts that haven't been sent. */
    fun forget(context: Context) {
        prefs(context).edit().remove("pending").remove("last_ping").remove("last_day").apply()
    }

    private fun today(): String = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())

    /** "1080p", "720p", "mp3 320", "m4a"… or "" when unknown. */
    internal fun quality(item: DownloadEntity): String = when (item.mediaType) {
        MediaType.AUDIO -> listOf(item.audioFormat.lowercase(Locale.ROOT), if (item.audioBitrate > 0) "${item.audioBitrate}" else "")
            .filter { it.isNotBlank() }.joinToString(" ").take(20)
        MediaType.VIDEO -> Regex("""(\d{3,4})P""", RegexOption.IGNORE_CASE).find(item.formatLabel)?.groupValues?.get(1)?.let { "${it}p" }
            ?: if (item.formatLabel.contains("BEST", ignoreCase = true)) "best" else ""
    }
}
