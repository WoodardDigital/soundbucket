package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import com.woodarddigital.soundbucket.core.model.SyncBookmarkOp
import com.woodarddigital.soundbucket.core.model.SyncBookmarkResult
import com.woodarddigital.soundbucket.core.model.SyncPlayResult
import com.woodarddigital.soundbucket.core.model.SyncProgressEntry
import com.woodarddigital.soundbucket.core.model.SyncProgressResult
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncFlushTest : SyncTestBase() {
    @Test
    fun emptyOutboxMakesNoRequest() = runBlocking {
        assertEquals(FlushResult.Idle, engine().flush())
        assertEquals(0, requests.size)
    }

    @Test
    fun fourHundredFiftyEntriesGoOutAs200_200_50() = runBlocking {
        insertProgressRows(450)
        handler = ::applyAll
        val r = engine().flush()
        assertEquals(FlushResult.Flushed(3, 450), r)
        assertEquals(listOf(200, 200, 50), requests.map { syncRequest(it).progress.size })
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun exactly200EntriesTakeOneRequestPlusNoEmptyOne() = runBlocking {
        insertProgressRows(200)
        handler = ::applyAll
        assertEquals(FlushResult.Flushed(1, 200), engine().flush())
        assertEquals(1, requests.size)
    }

    @Test
    fun aRequestCarriesAllThreeLists() = runBlocking {
        val w = writer()
        w.enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        w.enqueueBookmarkUpsert("b1", 5, "n", id = "bm1")
        w.enqueuePlay("t1", "album", "al1", 1, 40_000)
        handler = ::applyAll
        engine().flush()
        assertEquals(1, requests.size)
        val sent = syncRequest(requests[0])
        assertEquals(1, sent.progress.size)
        assertEquals(1, sent.bookmarks.size)
        assertEquals(1, sent.plays.size)
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun backoffDoublesFromFiveSecondsAndCapsAtFiveMinutes() = runBlocking {
        insertProgressRows(1)
        handler = { error(500, "internal_error") }
        val e = engine()
        val expected = listOf(5_000L, 10_000L, 20_000L, 40_000L, 80_000L, 160_000L, 300_000L, 300_000L)
        for (delay in expected) {
            val before = time.now
            val r = e.flush() as FlushResult.Failed
            assertEquals(before + delay, r.retryAtMs)
            // While waiting: no request goes out.
            val n = requests.size
            assertEquals(FlushResult.Backoff(r.retryAtMs), e.flush())
            assertEquals(n, requests.size)
            time.now = r.retryAtMs
        }
        assertEquals(1, db.outboxDao().count()) // rows are kept
    }

    @Test
    fun retryAfterOverridesAShorterBackoff() = runBlocking {
        insertProgressRows(1)
        handler = { error(429, "rate_limited", retryAfter = 120) }
        val r = engine().flush() as FlushResult.Failed
        assertEquals(time.now + 120_000L, r.retryAtMs)
    }

    @Test
    fun retryAfterShorterThanBackoffIsIgnored() = runBlocking {
        insertProgressRows(1)
        handler = { error(429, "rate_limited", retryAfter = 1) }
        val r = engine().flush() as FlushResult.Failed
        assertEquals(time.now + 5_000L, r.retryAtMs)
    }

    @Test
    fun aSuccessResetsTheBackoff() = runBlocking {
        insertProgressRows(1)
        val e = engine()
        handler = { error(503, "internal_error") }
        e.flush()
        time.advance(5_000)
        handler = ::applyAll
        assertTrue(e.flush() is FlushResult.Flushed)
        insertProgressRows(1, at = time.now + 1)
        handler = { error(503, "internal_error") }
        val r = e.flush() as FlushResult.Failed
        assertEquals(time.now + 5_000L, r.retryAtMs) // back to the first step
    }

    @Test
    fun networkFailureBacksOffAndKeepsRows() = runBlocking {
        insertProgressRows(2)
        server.shutdown() // nothing listens any more: connection refused
        val r = engine().flush()
        assertTrue(r is FlushResult.Failed)
        assertEquals("network_error", (r as FlushResult.Failed).code)
        assertEquals(2, db.outboxDao().count())
    }

    @Test
    fun resetBackoffAllowsAnImmediateRetry() = runBlocking {
        insertProgressRows(1)
        val e = engine()
        handler = { error(500, "internal_error") }
        e.flush()
        e.resetBackoff()
        handler = ::applyAll
        assertTrue(e.flush() is FlushResult.Flushed)
    }

    @Test
    fun unauthorizedStopsWithoutBackoffAndKeepsRows() = runBlocking {
        insertProgressRows(1)
        val e = engine()
        handler = { error(401, "unauthorized") }
        assertEquals(FlushResult.Unauthorized, e.flush())
        assertEquals(1, db.outboxDao().count())
        handler = ::applyAll
        assertTrue(e.flush() is FlushResult.Flushed) // not backed off: sign-in resumes at once
    }

    @Test
    fun permanentPerEntryErrorsAreDroppedAndLogged() = runBlocking {
        val w = writer()
        val codes = listOf("not_found", "invalid_duration", "timestamp_too_old", "invalid_request")
        codes.forEachIndexed { i, _ -> w.enqueueProgress("b$i", positionMs = 1, durationMs = 10, isFinished = false) }
        handler = {
            syncResponse(progress = codes.mapIndexed { i, c -> SyncProgressResult("b$i", "book", false, null, err(c)) })
        }
        engine().flush()
        assertEquals(0, db.outboxDao().count())
        assertEquals(4, logger.lines.size)
        assertTrue(logger.lines.all { "dropping" in it })
    }

    @Test
    fun otherPerEntryErrorsKeepTheRowWithItsOwnBackoff() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        handler = { syncResponse(progress = listOf(SyncProgressResult("b1", "book", false, null, err("internal_error")))) }
        val e = engine()
        e.flush()
        val row = db.outboxDao().getAll().single()
        assertEquals(1, row.attempts)
        assertEquals("internal_error", row.lastError)
        assertEquals(time.now + 5_000L, row.nextAttemptAt)
        assertTrue(logger.lines.isEmpty())
        // Not due yet: nothing is sent.
        val n = requests.size
        assertEquals(FlushResult.Idle, e.flush())
        assertEquals(n, requests.size)
        // Due again, fails again: the row's own backoff doubles.
        time.advance(5_000)
        e.flush()
        assertEquals(time.now + 10_000L, db.outboxDao().getAll().single().nextAttemptAt)
    }

    @Test
    fun permanentErrorOnAPlayDropsIt() = runBlocking {
        writer().enqueuePlay("t1", "album", "al1", 1, 5)
        handler = { req -> syncResponse(plays = syncRequest(req).plays.map { SyncPlayResult(it.clientId, false, err("invalid_request")) }) }
        engine().flush()
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun playsAreDeletedEvenWhenNotRecorded() = runBlocking {
        writer().enqueuePlay("t1", "album", "al1", 1, 40_000)
        handler = { req -> syncResponse(plays = syncRequest(req).plays.map { SyncPlayResult(it.clientId, false, null) }) }
        engine().flush()
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun settledRowIsRemovedWhenUnchanged() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        handler = ::applyAll
        engine().flush()
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun aNewerWriteDuringTheFlushSurvivesAndDoesNotDoubleCountListenedTime() = runBlocking {
        val w = writer()
        w.enqueueProgress("b1", positionMs = 1000, durationMs = 60_000, isFinished = false, listenedMs = 1000)
        handler = { req ->
            // The player saves again while the request is in flight; the writer coalesces into the sent row.
            runBlocking {
                time.advance(1000)
                w.enqueueProgress("b1", positionMs = 2000, durationMs = 60_000, isFinished = false, listenedMs = 500)
            }
            applyAll(req)
        }
        engine().flush()
        handler = ::applyAll
        val remaining = db.outboxDao().getAll().single()
        val e = StoreJson.json.decodeFromString(SyncProgressEntry.serializer(), remaining.payload)
        assertEquals(2000L, e.positionMs)
        assertEquals(500L, e.listenedMs) // the 1000 ms already sent is not sent again
        assertEquals(2000L, db.progressDao().get(ProgressTargetType.BOOK, "b1")!!.positionMs)
    }

    @Test
    fun winningRowFromTheServerIsMergedWhenStrictlyNewer() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1000, durationMs = 10_000, isFinished = false)
        val ours = time.now
        handler = {
            syncResponse(progress = listOf(SyncProgressResult("b1", "book", false, row("b1", 9000, ours + 500, server = 77), null)))
        }
        engine().flush()
        val p = db.progressDao().get(ProgressTargetType.BOOK, "b1")!!
        assertEquals(9000L, p.positionMs)
        assertEquals(ours + 500, p.clientUpdatedAt)
        assertEquals(0, db.outboxDao().count()) // an unapplied write is still settled
    }

    @Test
    fun anOlderWinnerDoesNotOverwriteALocalWrite() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1000, durationMs = 10_000, isFinished = false)
        val ours = time.now
        handler = {
            syncResponse(progress = listOf(SyncProgressResult("b1", "book", false, row("b1", 9000, ours - 500), null)))
        }
        engine().flush()
        assertEquals(1000L, db.progressDao().get(ProgressTargetType.BOOK, "b1")!!.positionMs)
    }

    @Test
    fun anAppliedWriteGetsTheServerAcknowledgement() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1000, durationMs = 10_000, isFinished = false)
        handler = ::applyAll // echoes serverUpdatedAt = 5000
        engine().flush()
        assertEquals(5000L, db.progressDao().get(ProgressTargetType.BOOK, "b1")!!.serverUpdatedAt)
    }

    @Test
    fun returnedBookmarkRowsAreMerged() = runBlocking {
        val w = writer()
        val id = w.enqueueBookmarkUpsert("b1", 500, "mine", id = "bm1")
        val at = time.now
        handler = {
            syncResponse(bookmarks = listOf(SyncBookmarkResult(id, true, bookmark(id, pos = 500, at = at, note = "mine", server = 9), null)))
        }
        engine().flush()
        assertEquals(0, db.outboxDao().count())
        assertEquals("mine", db.bookmarkDao().get("bm1")!!.note)
    }

    @Test
    fun aBookmarkWinnerOlderThanAPendingLocalWriteIsNotMerged() = runBlocking {
        val w = writer()
        w.enqueueBookmarkUpsert("b1", 500, "v1", id = "bm1")
        handler = {
            // While in flight the user edits the note again (a newer pending op replaces the sent row).
            runBlocking { time.advance(10); w.enqueueBookmarkUpsert("b1", 500, "v2", id = "bm1") }
            syncResponse(bookmarks = listOf(SyncBookmarkResult("bm1", true, bookmark("bm1", pos = 500, at = time.now - 10, note = "v1"), null)))
        }
        engine().flush()
        assertEquals("v2", db.bookmarkDao().get("bm1")!!.note)
        assertEquals(1, db.outboxDao().count()) // the newer op is still pending
    }

    @Test
    fun bookmarkDeleteIsSettledAndKeepsItsTombstone() = runBlocking {
        val w = writer()
        w.enqueueBookmarkUpsert("b1", 500, "x", id = "bm1")
        time.advance(5)
        w.enqueueBookmarkDelete("bm1")
        val at = time.now
        handler = {
            syncResponse(bookmarks = listOf(SyncBookmarkResult("bm1", true, bookmark("bm1", at = at, deleted = at), null)))
        }
        engine().flush()
        assertEquals(0, db.outboxDao().count())
        assertEquals(at, db.bookmarkDao().get("bm1")!!.deletedAt)
        assertTrue(db.bookmarkDao().getAllForItem("b1").all { it.deletedAt != null })
    }

    @Test
    fun missingResultKeepsTheRowAndBacksItOff() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        handler = { syncResponse() }
        engine().flush()
        val row = db.outboxDao().getAll().single()
        assertEquals("no_result", row.lastError)
        assertTrue(row.nextAttemptAt > time.now)
    }

    @Test
    fun unreadableRowsAreDropped() = runBlocking {
        db.outboxDao().enqueue(
            com.woodarddigital.soundbucket.core.database.entity.OutboxEntity(
                kind = "progress", payload = "not json", createdAt = 1, dedupeKey = "progress:book:x",
            ),
        )
        assertEquals(FlushResult.Idle, engine().flush())
        assertEquals(0, db.outboxDao().count())
        assertNull(requests.firstOrNull())
    }
}
