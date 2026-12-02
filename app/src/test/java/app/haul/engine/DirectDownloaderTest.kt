package app.haul.engine

import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.InetSocketAddress
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger
import kotlin.random.Random

/** Runs the direct downloader against a small local web server. */
class DirectDownloaderTest {
    private val data = Random(7).nextBytes(5 * 1024 * 1024 + 123)
    private lateinit var server: HttpServer
    private lateinit var dir: File
    private val rangeRequests = AtomicInteger()
    private var supportRanges = true
    private var cutAfter = -1 // bytes sent per response before dropping the connection, -1 for never
    private val base get() = "http://127.0.0.1:${server.address.port}"

    @Before fun setUp() {
        dir = Files.createTempDirectory("direct").toFile()
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/file.bin") { ex ->
            val range = ex.requestHeaders.getFirst("Range")
            var start = 0
            var end = data.size - 1
            ex.responseHeaders.add("Content-Type", "application/octet-stream")
            ex.responseHeaders.add("ETag", "\"v1\"")
            if (supportRanges && range != null) {
                rangeRequests.incrementAndGet()
                val m = Regex("""bytes=(\d+)-(\d*)""").find(range)!!
                start = m.groupValues[1].toInt()
                if (m.groupValues[2].isNotEmpty()) end = minOf(end, m.groupValues[2].toInt())
                ex.responseHeaders.add("Content-Range", "bytes $start-$end/${data.size}")
                ex.sendResponseHeaders(206, (end - start + 1).toLong())
            } else {
                ex.sendResponseHeaders(200, data.size.toLong())
            }
            ex.responseBody.use { out ->
                val n = end - start + 1
                val send = if (cutAfter in 0 until n) cutAfter else n
                out.write(data, start, send)
                if (send < n) ex.close()
            }
        }
        server.createContext("/page") { ex ->
            ex.responseHeaders.add("Content-Type", "text/html")
            val b = "<html></html>".toByteArray()
            ex.sendResponseHeaders(200, b.size.toLong())
            ex.responseBody.use { it.write(b) }
        }
        server.start()
    }

    @After fun tearDown() {
        server.stop(0)
        dir.deleteRecursively()
    }

    @Test fun downloadsInPieces() = runBlocking {
        var last: ProgressSnapshot? = null
        val f = DirectDownloader().download("$base/file.bin", dir, "t1") { last = it }
        assertEquals("file.bin", f.name)
        assertArrayEquals(data, f.readBytes())
        assertTrue(rangeRequests.get() > 5) // probe + several pieces
        assertTrue(last!!.processing)
        assertFalse(File(dir, DirectDownloader.STATE_NAME).exists())
    }

    @Test fun worksWithoutRanges() = runBlocking {
        supportRanges = false
        val f = DirectDownloader().download("$base/file.bin", dir, "t2") {}
        assertArrayEquals(data, f.readBytes())
    }

    @Test fun resumesAfterDrops() = runBlocking {
        cutAfter = 200_000
        val f = DirectDownloader().download("$base/file.bin", dir, "t3") {}
        assertArrayEquals(data, f.readBytes())
    }

    @Test fun refusesWebPages() = runBlocking {
        try {
            DirectDownloader().download("$base/page", dir, "t4") {}
            fail("should refuse")
        } catch (e: EngineException) {
            assertTrue(e.message!!.contains("web page"))
            assertTrue(e.log.lowercase().contains("unsupported url"))
        }
        assertTrue(DirectDownloader().looksLikeFile("$base/file.bin"))
        assertFalse(DirectDownloader().looksLikeFile("$base/page"))
    }

    @Test fun resumesFromSavedState() = runBlocking {
        // First run: stop part-way through.
        val d = DirectDownloader()
        cutAfter = 300_000
        var stopped = false
        try {
            d.download("$base/file.bin", dir, "t5") { p -> if (p.downloaded > 1_000_000 && !stopped) { stopped = true; d.cancel("t5") } }
        } catch (e: EngineException) {
            assertTrue(e.canceled)
        }
        assertTrue(File(dir, DirectDownloader.STATE_NAME).exists())
        val saved = DirectState.fromJson(File(dir, DirectDownloader.STATE_NAME).readText())!!
        assertTrue(saved.downloaded > 0)
        cutAfter = -1
        val before = rangeRequests.get()
        val f = DirectDownloader().download("$base/file.bin", dir, "t5") {}
        assertArrayEquals(data, f.readBytes())
        assertTrue(rangeRequests.get() > before)
    }
}
