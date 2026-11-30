package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.model.Chapter
import com.woodarddigital.soundbucket.core.model.ItemDetail
import com.woodarddigital.soundbucket.core.model.ItemFile
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BookTimelineTest {
    private val files = listOf(TimelineFile("a", 0, 600_000), TimelineFile("b", 600_000, 600_000), TimelineFile("c", 1_200_000, 300_000))
    private val chapters = listOf(
        Chapter(0, 0, 400_000, "One"),
        Chapter(1, 400_000, 900_000, "Two"),
        Chapter(2, 900_000, 1_500_000, "Three"),
    )
    private val t = BookTimeline(files, chapters)

    @Test fun durationIsTheEndOfTheLastFile() = assertEquals(1_500_000, t.durationMs)

    @Test fun locateFindsTheFileAndOffsetInIt() {
        assertEquals(0 to 0L, t.locate(0))
        assertEquals(0 to 599_999L, t.locate(599_999))
        assertEquals(1 to 0L, t.locate(600_000))
        assertEquals(1 to 100_000L, t.locate(700_000))
        assertEquals(2 to 50_000L, t.locate(1_250_000))
        // past the end clamps to the last file
        assertEquals(2 to 400_000L, t.locate(1_600_000))
    }

    @Test fun bookPositionInvertsLocate() {
        for (ms in listOf(0L, 1L, 599_999L, 600_000L, 1_000_000L, 1_499_999L)) {
            val (i, p) = t.locate(ms)
            assertEquals(ms, t.bookPosition(i, p))
        }
    }

    @Test fun chapterIndexIsTheLastChapterStartingAtOrBefore() {
        assertEquals(0, t.chapterIndexAt(0))
        assertEquals(0, t.chapterIndexAt(399_999))
        assertEquals(1, t.chapterIndexAt(400_000))
        assertEquals(2, t.chapterIndexAt(1_400_000))
        assertEquals(-1, BookTimeline(files, emptyList()).chapterIndexAt(10))
    }

    @Test fun scopeMakesPositionRelativeToTheChapter() {
        val s = t.scopeAt(500_000)
        assertEquals(2, s.number)
        assertEquals("Two", s.title)
        assertEquals(100_000, s.positionMs)
        assertEquals(500_000, s.durationMs)
        assertEquals(400_000, s.remainingMs)
    }

    @Test fun noChaptersScopesTheWholeBook() {
        val s = BookTimeline(files, emptyList()).scopeAt(700_000)
        assertEquals(0, s.number)
        assertEquals(1_500_000, s.durationMs)
        assertEquals(700_000, s.positionMs)
    }

    @Test fun previousChapterRestartsAfterThreeSecondsElseGoesBack() {
        assertEquals(400_000, t.previousChapterTarget(410_000)) // 10 s in: restart this chapter
        assertEquals(0, t.previousChapterTarget(401_000)) // 1 s in: the previous one
        assertEquals(0, t.previousChapterTarget(10_000)) // first chapter restarts
    }

    @Test fun nextChapterIsNullOnTheLast() {
        assertEquals(400_000L, t.nextChapterTarget(10))
        assertEquals(900_000L, t.nextChapterTarget(450_000))
        assertNull(t.nextChapterTarget(1_000_000))
    }

    @Test fun chapterEndFeedsTheSleepTimer() {
        assertEquals(900_000L, t.chapterEndAt(450_000))
        assertNull(BookTimeline(files, emptyList()).chapterEndAt(0))
    }

    @Test fun finishedWithin30sOfTheEnd() {
        assertTrue(BookTimeline.isFinished(1_470_000, 1_500_000))
        assertFalse(BookTimeline.isFinished(1_469_999, 1_500_000))
        assertFalse(BookTimeline.isFinished(0, 0))
    }

    @Test fun offsetsComeFromTheFileDurationsInIndexOrder() {
        val detail = ItemDetail(
            id = "b1", libraryId = "l", title = "T", durationMs = 1,
            files = listOf(ItemFile("z", 1, 999, 500), ItemFile("y", 0, 123, 700)),
        )
        val tl = BookTimeline.of(detail)
        assertEquals(listOf("y" to 0L, "z" to 700L), tl.files.map { it.fileId to it.offsetMs })
        assertEquals(1_200, tl.durationMs)
    }
}
