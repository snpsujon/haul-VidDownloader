package app.haul.engine

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class YtDlpTaggingTest {
    @Test fun keepsFileWhenOnlyTaggingFailed() {
        val log = """
            [info] 123: Downloading 1 format(s): 0
            [download] /x/CapCut [123].unknown_video has already been downloaded
            [haul]NA|1100606|NA|NA|NA
            [Metadata] Adding metadata to "/x/CapCut [123].unknown_video"
        """.trimIndent()
        assertTrue(YtDlp.failedWhileTagging(log, "ERROR: Postprocessing: Error opening output files: Invalid argument"))
    }

    @Test fun stillFailsWhenConvertingBroke() {
        val log = """
            [download] Destination: /x/a.webm
            [ExtractAudio] Destination: /x/a.mp3
        """.trimIndent()
        assertFalse(YtDlp.failedWhileTagging(log, "ERROR: Postprocessing: audio conversion failed"))
    }

    @Test fun stillFailsOnDownloadErrors() {
        assertFalse(YtDlp.failedWhileTagging("[download] Destination: /x/a.mp4", "ERROR: HTTP Error 403: Forbidden"))
    }

    @Test fun optionsKeepIdsShortAndRewrapUnknownFiles() {
        assertTrue(YtDlp.OUTPUT_TEMPLATE.contains("%(id).60B"))
        assertTrue(YtDlp.SAFE_NAME_ARGS.containsAll(listOf("--remux-video", "unknown_video>mp4")))
    }
}
