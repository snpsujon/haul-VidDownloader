package app.haul.engine

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DirectLinksTest {
    @Test fun spotsFileLinks() {
        assertTrue(DirectLinks.isDirectFile("https://example.com/files/setup.zip"))
        assertTrue(DirectLinks.isDirectFile("https://example.com/a/b/App.APK?token=1"))
        assertTrue(DirectLinks.isDirectFile("http://cdn.example.com/clip.mp4"))
        assertFalse(DirectLinks.isDirectFile("https://www.youtube.com/watch?v=abc"))
        assertFalse(DirectLinks.isDirectFile("https://example.com/stream/master.m3u8"))
        assertFalse(DirectLinks.isDirectFile("https://example.com/page.html"))
        assertFalse(DirectLinks.isDirectFile("ftp://example.com/a.zip"))
    }

    @Test fun labelsAndAudio() {
        assertEquals("ZIP FILE", DirectLinks.label("https://x.com/a.zip"))
        assertEquals("FILE", DirectLinks.label("https://x.com/download"))
        assertTrue(DirectLinks.isAudio("https://x.com/song.mp3"))
        assertFalse(DirectLinks.isAudio("https://x.com/movie.mp4"))
    }

    @Test fun knowsWhenYtDlpGaveUp() {
        assertTrue(DirectLinks.ytDlpGaveUp("ERROR: Unsupported URL: https://x.com/f"))
        assertTrue(DirectLinks.ytDlpGaveUp("ERROR: [generic] No video formats found!"))
        assertFalse(DirectLinks.ytDlpGaveUp("ERROR: HTTP Error 403: Forbidden"))
    }

    @Test fun stripsMetaByteRanges() {
        assertEquals(
            "https://video.xx.fbcdn.net/v/t42/a.mp4?_nc_cat=1&efg=abc",
            DirectLinks.clean("https://video.xx.fbcdn.net/v/t42/a.mp4?_nc_cat=1&bytestart=0&byteend=999&efg=abc"),
        )
        assertEquals("https://scontent.cdninstagram.com/v.mp4", DirectLinks.clean("https://scontent.cdninstagram.com/v.mp4?bytestart=5&byteend=9"))
        val other = "https://example.com/a.mp4?bytestart=0&byteend=9"
        assertEquals(other, DirectLinks.clean(other))
    }

    @Test fun splitsRanges() {
        assertEquals(emptyList<LongRange>(), DirectLinks.splitRanges(0))
        assertEquals(listOf(0L..99L), DirectLinks.splitRanges(100))
        val r = DirectLinks.splitRanges(10L shl 20)
        assertEquals(8, r.size)
        assertEquals(0L, r.first().first)
        assertEquals((10L shl 20) - 1, r.last().last)
        for (i in 1 until r.size) assertEquals(r[i - 1].last + 1, r[i].first)
        assertEquals(3, DirectLinks.splitRanges(3L shl 20).size)
    }

    @Test fun picksFileNames() {
        assertEquals("report.pdf", DirectLinks.fileName("attachment; filename=\"report.pdf\"", "https://x.com/dl?id=1", null))
        assertEquals("naïve file.zip", DirectLinks.fileName("attachment; filename*=UTF-8''na%C3%AFve%20file.zip", "https://x.com/dl", null))
        assertEquals("My File.zip", DirectLinks.fileName(null, "https://x.com/files/My%20File.zip?x=1", null))
        assertEquals("download.mp4", DirectLinks.fileName(null, "https://x.com/", "video/mp4"))
        assertEquals("watch.mp4", DirectLinks.fileName(null, "https://x.com/watch", "video/mp4; codecs=avc1"))
        assertEquals("a_b.txt", DirectLinks.fileName("attachment; filename=\"a:b.txt\"", "https://x.com/", null))
        assertEquals("evil.txt", DirectLinks.fileName("attachment; filename=\"../../evil.txt\"", "https://x.com/", null))
        val long = DirectLinks.safe("x".repeat(300) + ".zip")
        assertEquals(150, long.length)
        assertTrue(long.endsWith(".zip"))
    }

    @Test fun webPages() {
        assertTrue(DirectLinks.isWebPage("text/html; charset=utf-8"))
        assertFalse(DirectLinks.isWebPage("application/zip"))
        assertFalse(DirectLinks.isWebPage(null))
    }

    @Test fun stateRoundTrips() {
        val s = DirectState.fresh("https://x.com/a.zip", "a.zip", 5L shl 20, "\"e1\"", "Tue", true)
        assertEquals(5, s.parts.size)
        val back = DirectState.fromJson(s.copy(parts = s.parts.map { it.copy(done = 7) }).toJson())
        assertNotNull(back)
        assertEquals(35L, back!!.downloaded)
        assertEquals(s.url, back.url)
        assertTrue(back.matches(5L shl 20, "\"e1\"", "Tue"))
        assertFalse(back.matches(5L shl 20, "\"e2\"", "Tue"))
        assertFalse(back.matches(6L shl 20, "\"e1\"", "Tue"))
        assertNull(DirectState.fromJson("not json"))
    }

    @Test fun unknownSizeIsOnePiece() {
        val s = DirectState.fresh("https://x.com/a", "a", 0, "", "", true)
        assertEquals(1, s.parts.size)
        assertFalse(s.ranges)
        assertEquals(-1L, s.parts[0].end)
    }
}
