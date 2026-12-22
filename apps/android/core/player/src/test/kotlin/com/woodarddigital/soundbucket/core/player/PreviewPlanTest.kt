package com.woodarddigital.soundbucket.core.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** Where a share preview plays: the same file, and the same end, the server's clip will have. */
class PreviewPlanTest {
    private val timeline = BookTimeline(
        files = listOf(
            TimelineFile("f1", 0, 600_000),
            TimelineFile("f2", 600_000, 600_000),
            TimelineFile("f3", 1_200_000, 300_000),
        ),
        chapters = emptyList(),
    )

    @Test fun `a range inside one file plays at its position in that file`() {
        val p = PreviewPlan.book("b1", timeline, 700_000, 760_000)!!
        assertEquals(MediaRef.BookFile("b1", "f2"), p.ref)
        assertEquals(100_000, p.startMs)
        assertEquals(160_000, p.endMs)
        assertEquals(60_000, p.lengthMs)
    }

    @Test fun `a range that crosses a file boundary stops where the file ends`() {
        val p = PreviewPlan.book("b1", timeline, 570_000, 630_000)!!
        assertEquals(MediaRef.BookFile("b1", "f1"), p.ref)
        assertEquals(570_000, p.startMs)
        assertEquals(600_000, p.endMs)
    }

    @Test fun `a start exactly on a file boundary belongs to the next file`() {
        val p = PreviewPlan.book("b1", timeline, 600_000, 660_000)!!
        assertEquals(MediaRef.BookFile("b1", "f2"), p.ref)
        assertEquals(0, p.startMs)
        assertEquals(60_000, p.endMs)
    }

    @Test fun `the last file takes the rest`() {
        val p = PreviewPlan.book("b1", timeline, 1_400_000, 1_460_000)!!
        assertEquals(MediaRef.BookFile("b1", "f3"), p.ref)
        assertEquals(200_000, p.startMs)
        assertEquals(260_000, p.endMs)
    }

    @Test fun `a book with no files has nothing to preview`() {
        assertNull(PreviewPlan.book("b1", BookTimeline(emptyList(), emptyList()), 0, 60_000))
    }

    @Test fun `a track or episode plays its own range`() {
        val p = PreviewPlan.single(MediaRef.Track("t1"), 5_000, 35_000)
        assertEquals(MediaRef.Track("t1"), p.ref)
        assertEquals(30_000, p.lengthMs)
    }
}
