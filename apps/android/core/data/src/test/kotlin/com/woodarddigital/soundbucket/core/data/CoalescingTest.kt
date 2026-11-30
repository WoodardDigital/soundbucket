package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.Chapter
import com.woodarddigital.soundbucket.core.model.SyncBookmarkOp
import com.woodarddigital.soundbucket.core.model.SyncProgressEntry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CoalescingTest {
    private fun p(at: Long, pos: Long = at, listened: Long? = null, streamed: Boolean? = null) = SyncProgressEntry(
        itemId = "b1", positionMs = pos, durationMs = 1000, isFinished = false, clientUpdatedAt = at, deviceId = "d",
        listenedMs = listened, streamed = streamed,
    )

    @Test
    fun newerClientUpdatedAtWins() {
        assertEquals(20L, mergeProgress(p(10), p(20)).positionMs)
        assertEquals(20L, mergeProgress(p(20), p(10)).positionMs)
    }

    @Test
    fun tieGoesToIncoming() {
        assertEquals(99L, mergeProgress(p(10, pos = 1), p(10, pos = 99)).positionMs)
    }

    @Test
    fun noExistingReturnsIncoming() {
        val incoming = p(5, listened = 100)
        assertEquals(incoming, mergeProgress(null, incoming))
    }

    @Test
    fun listenedMsIsSummed() {
        assertEquals(300L, mergeProgress(p(1, listened = 100), p(2, listened = 200)).listenedMs)
        assertEquals(200L, mergeProgress(p(1), p(2, listened = 200)).listenedMs)
        assertNull(mergeProgress(p(1), p(2)).listenedMs)
    }

    @Test
    fun listenedMsIsCappedAtSixHours() {
        val six = 6 * 3600_000L
        assertEquals(six, mergeProgress(p(1, listened = six - 10), p(2, listened = 50)).listenedMs)
    }

    @Test
    fun streamedFalseOnlyWhenBothWereOffline() {
        assertEquals(false, mergeProgress(p(1, streamed = false), p(2, streamed = false)).streamed)
        assertEquals(true, mergeProgress(p(1, streamed = false), p(2, streamed = true)).streamed)
        assertEquals(true, mergeProgress(p(1, streamed = true), p(2, streamed = false)).streamed)
        assertEquals(true, mergeProgress(p(1, streamed = false), p(2)).streamed)
        assertNull(mergeProgress(p(1), p(2)).streamed)
    }

    @Test
    fun bookmarkLatestOpWinsAndTieGoesToIncoming() {
        val up = SyncBookmarkOp.Upsert("x", "b", 1, "n", clientUpdatedAt = 10)
        val del = SyncBookmarkOp.Delete("x", clientUpdatedAt = 20)
        assertEquals(del, mergeBookmark(up, del))
        assertEquals(del, mergeBookmark(del, up)) // the older upsert does not replace the newer delete
        val tie = SyncBookmarkOp.Delete("x", clientUpdatedAt = 10)
        assertEquals(tie, mergeBookmark(up, tie))
    }

    @Test
    fun backoffSchedule() {
        assertEquals(listOf(5_000L, 10_000L, 20_000L, 40_000L, 80_000L, 160_000L, 300_000L, 300_000L), (1..8).map { Backoff.delayMs(it) })
        assertEquals(0L, Backoff.delayMs(0))
        assertEquals(300_000L, Backoff.delayMs(10_000)) // no overflow
    }

    @Test
    fun chapterNumberIsOneBasedAndClamped() {
        val ch = listOf(Chapter(0, 0, 100), Chapter(1, 100, 200), Chapter(2, 200, 300))
        assertEquals(1, chapterNumberAt(ch, 0))
        assertEquals(1, chapterNumberAt(ch, 99))
        assertEquals(2, chapterNumberAt(ch, 100))
        assertEquals(3, chapterNumberAt(ch, 10_000))
        assertNull(chapterNumberAt(emptyList(), 5))
    }
}
