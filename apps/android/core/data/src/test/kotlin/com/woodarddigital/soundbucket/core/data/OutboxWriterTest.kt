package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import com.woodarddigital.soundbucket.core.model.PlayEntry
import com.woodarddigital.soundbucket.core.model.SyncBookmarkOp
import com.woodarddigital.soundbucket.core.model.SyncProgressEntry
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OutboxWriterTest : DataTestBase() {
    private val trigger = FakeTrigger()

    private fun writer(offsetMs: Long = 0) = RoomOutboxWriter(
        db.outboxDao(), db.progressDao(), db.bookmarkDao(), clock(offsetMs), time, { "device-1" }, trigger, OutboxLock(),
    )

    private fun decodeProgress(text: String) = StoreJson.json.decodeFromString(SyncProgressEntry.serializer(), text)

    @Test
    fun progressIsWrittenLocallyFirstThenQueued() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 5000, durationMs = 60000, isFinished = false, listenedMs = 4000)
        val local = db.progressDao().get(ProgressTargetType.BOOK, "b1")!!
        assertEquals(5000L, local.positionMs)
        assertEquals(time.now, local.clientUpdatedAt)
        val row = db.outboxDao().findByDedupeKey("progress:book:b1")!!
        assertEquals("progress", row.kind)
        val entry = decodeProgress(row.payload)
        assertEquals("device-1", entry.deviceId)
        assertEquals(4000L, entry.listenedMs)
        assertEquals(1, trigger.requests)
    }

    @Test
    fun clientUpdatedAtUsesTheServerClockOffset() = runBlocking {
        // The device clock is 10 minutes behind the server.
        writer(offsetMs = 10 * 60_000L).enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        val at = db.progressDao().get(ProgressTargetType.BOOK, "b1")!!.clientUpdatedAt
        assertEquals(time.now + 10 * 60_000L, at)
        assertEquals(at, decodeProgress(db.outboxDao().findByDedupeKey("progress:book:b1")!!.payload).clientUpdatedAt)
    }

    @Test
    fun bookmarkTimestampsUseTheServerClockToo() = runBlocking {
        val id = writer(offsetMs = -5 * 60_000L).enqueueBookmarkUpsert("b1", 100, "note")
        assertEquals(time.now - 5 * 60_000L, db.bookmarkDao().get(id)!!.updatedAt)
    }

    @Test
    fun successiveProgressWritesCoalesceIntoOneRow() = runBlocking {
        val w = writer()
        w.enqueueProgress("b1", positionMs = 1000, durationMs = 60000, isFinished = false, listenedMs = 1000, streamed = false)
        time.advance(15_000)
        w.enqueueProgress("b1", positionMs = 16000, durationMs = 60000, isFinished = false, listenedMs = 15000, streamed = false)
        val rows = db.outboxDao().getAll()
        assertEquals(1, rows.size)
        val e = decodeProgress(rows[0].payload)
        assertEquals(16000L, e.positionMs)
        assertEquals(16000L, e.listenedMs)
        assertEquals(false, e.streamed)
        assertEquals(2, trigger.requests)
    }

    @Test
    fun progressForABookAndAnEpisodeWithTheSameIdStaySeparate() = runBlocking {
        val w = writer()
        w.enqueueProgress("x", ProgressTargetType.BOOK, 1, 10, false)
        w.enqueueProgress("x", ProgressTargetType.EPISODE, 2, 10, false)
        assertEquals(2, db.outboxDao().count())
        assertNotNull(db.outboxDao().findByDedupeKey("progress:episode:x"))
    }

    @Test
    fun twoWritesInTheSameMillisecondDoNotTie() = runBlocking {
        val w = writer()
        w.enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        w.enqueueProgress("b1", positionMs = 2, durationMs = 10, isFinished = false)
        assertEquals(2L, db.progressDao().get(ProgressTargetType.BOOK, "b1")!!.positionMs)
    }

    @Test
    fun finishedAtIsKeptOnceSet() = runBlocking {
        val w = writer()
        w.enqueueProgress("b1", positionMs = 10, durationMs = 10, isFinished = true)
        val first = db.progressDao().get(ProgressTargetType.BOOK, "b1")!!.finishedAt
        assertNotNull(first)
        time.advance(1000)
        w.enqueueProgress("b1", positionMs = 0, durationMs = 10, isFinished = false)
        assertEquals(first, db.progressDao().get(ProgressTargetType.BOOK, "b1")!!.finishedAt)
    }

    @Test
    fun requestFlushFalseDoesNotTrigger() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false, requestFlush = false)
        assertEquals(0, trigger.requests)
        assertEquals(1, db.outboxDao().count())
    }

    @Test
    fun bookmarkUpsertThenDeleteKeepsTheDeleteAndTombstonesLocally() = runBlocking {
        val w = writer()
        val id = w.enqueueBookmarkUpsert("b1", 500, "hello")
        assertEquals("hello", db.bookmarkDao().get(id)!!.note)
        time.advance(10)
        w.enqueueBookmarkDelete(id)
        val rows = db.outboxDao().getAll()
        assertEquals(1, rows.size)
        assertEquals("bookmark:$id", rows[0].dedupeKey)
        assertTrue(StoreJson.json.decodeFromString(SyncBookmarkOp.serializer(), rows[0].payload) is SyncBookmarkOp.Delete)
        assertNotNull(db.bookmarkDao().get(id)!!.deletedAt)
        assertEquals(0, db.bookmarkDao().observeForItem("b1").first().size)
    }

    @Test
    fun undoingADeleteResurrectsTheBookmarkWithItsCreatedAt() = runBlocking {
        val w = writer()
        val id = w.enqueueBookmarkUpsert("b1", 500, "hello")
        val created = db.bookmarkDao().get(id)!!.createdAt
        time.advance(10)
        w.enqueueBookmarkDelete(id)
        time.advance(10)
        w.enqueueBookmarkUpsert("b1", 500, "hello", id = id, createdAt = created)
        val b = db.bookmarkDao().get(id)!!
        assertNull(b.deletedAt)
        assertEquals(created, b.createdAt)
    }

    @Test
    fun playsAreImmutableRowsWithAClientIdAndNoDedupeKey() = runBlocking {
        val w = writer()
        val a = w.enqueuePlay("t1", "album", "al1", startedAt = 1, listenedMs = 40_000)
        val b = w.enqueuePlay("t1", "album", "al1", startedAt = 2, listenedMs = 40_000)
        val rows = db.outboxDao().getAll()
        assertEquals(2, rows.size)
        assertTrue(rows.all { it.kind == "play" && it.dedupeKey == null })
        val plays = rows.map { StoreJson.json.decodeFromString(PlayEntry.serializer(), it.payload) }
        assertEquals(setOf(a, b), plays.map { it.clientId }.toSet())
        assertEquals("device-1", plays[0].deviceId)
    }
}
