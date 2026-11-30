package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import com.woodarddigital.soundbucket.core.model.BookmarksResponse
import com.woodarddigital.soundbucket.core.model.LikeIdsResponse
import com.woodarddigital.soundbucket.core.model.ProgressListResponse
import com.woodarddigital.soundbucket.core.model.ProgressRow
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncPullTest : SyncTestBase() {
    private var progressRows: List<ProgressRow> = emptyList()
    private var bookmarkRows: List<com.woodarddigital.soundbucket.core.model.Bookmark> = emptyList()
    private var likeIds: List<String> = emptyList()
    private var bookmarks404 = false

    private fun serve(req: RecordedRequest): MockResponse = when (req.requestUrl!!.encodedPath) {
        "/api/progress" -> json(SoundBucketJson.encodeToString(ProgressListResponse.serializer(), ProgressListResponse(progressRows)))
        "/api/bookmarks" ->
            if (bookmarks404) error(404, "not_found")
            else json(SoundBucketJson.encodeToString(BookmarksResponse.serializer(), BookmarksResponse(bookmarkRows)))
        "/api/likes/ids" -> json(SoundBucketJson.encodeToString(LikeIdsResponse.serializer(), LikeIdsResponse(likeIds, 42)))
        "/api/sync" -> applyAll(req)
        else -> MockResponse().setResponseCode(404)
    }

    private fun since(): String? = requestsTo("/api/progress").last().requestUrl!!.queryParameter("updatedSince")

    private suspend fun progressSince() = db.syncStateDao().getLong("progressSince")

    init {
        handler = ::serve
    }

    @Test
    fun firstPullAsksForEverythingWithCursorZero() = runBlocking {
        engine().pull()
        assertEquals("0", since())
        assertEquals("0", requestsTo("/api/bookmarks").last().requestUrl!!.queryParameter("updatedSince"))
    }

    @Test
    fun cursorAdvancesToTheMaxServerUpdatedAt() = runBlocking {
        progressRows = listOf(row("a", 1, 10, server = 5_000), row("b", 1, 11, server = 9_000), row("c", 1, 12, server = 7_000))
        val e = engine()
        e.pull()
        assertEquals(9_000L, progressSince())
        e.pull()
        assertEquals("9000", since())
    }

    @Test
    fun cursorFallsBackToTheClientClockMinusOverlapWhenRowsLackServerUpdatedAt() = runBlocking {
        progressRows = listOf(row("a", 1, 10), row("b", 1, 11))
        val before = time.now
        engine().pull()
        assertEquals(before - SyncEngine.CURSOR_OVERLAP_MS, progressSince())
    }

    @Test
    fun fallbackCursorUsesTheServerClockOffset() = runBlocking {
        progressRows = listOf(row("a", 1, 10))
        val before = time.now
        engine(offsetMs = 10 * 60_000L).pull()
        assertEquals(before + 10 * 60_000L - SyncEngine.CURSOR_OVERLAP_MS, progressSince())
    }

    @Test
    fun emptyAnswerKeepsTheCursorAndItNeverMovesBackwards() = runBlocking {
        val e = engine()
        progressRows = listOf(row("a", 1, 10, server = 9_000))
        e.pull()
        progressRows = emptyList()
        e.pull()
        assertEquals(9_000L, progressSince())
        progressRows = listOf(row("b", 1, 10, server = 3_000)) // an older stamp (clock weirdness)
        e.pull()
        assertEquals(9_000L, progressSince())
    }

    @Test
    fun bookmarkCursorFollowsTheSameRules() = runBlocking {
        bookmarkRows = listOf(bookmark("x", at = 100, server = 8_000), bookmark("y", at = 101, server = 6_000))
        val e = engine()
        e.pull()
        assertEquals(8_000L, db.syncStateDao().getLong("bookmarksSince"))
        bookmarkRows = listOf(bookmark("z", at = 102))
        val before = time.now
        e.pull()
        assertEquals(maxOf(8_000L, before - SyncEngine.CURSOR_OVERLAP_MS), db.syncStateDao().getLong("bookmarksSince"))
    }

    @Test
    fun pulledProgressIsMergedStrictlyNewerWins() = runBlocking {
        val dao = db.progressDao()
        dao.upsertIfNewer(com.woodarddigital.soundbucket.core.database.entity.ProgressEntity("book", "tie", 100, 10_000, false, null, 50))
        dao.upsertIfNewer(com.woodarddigital.soundbucket.core.database.entity.ProgressEntity("book", "old", 100, 10_000, false, null, 50))
        dao.upsertIfNewer(com.woodarddigital.soundbucket.core.database.entity.ProgressEntity("book", "new", 100, 10_000, false, null, 50))
        progressRows = listOf(
            row("tie", 999, 50, server = 1), row("old", 999, 49, server = 1), row("new", 999, 51, server = 1),
            row("fresh", 7, 60, server = 1, type = "episode"),
        )
        engine().pull()
        assertEquals(100L, dao.get(ProgressTargetType.BOOK, "tie")!!.positionMs) // ties keep stored
        assertEquals(100L, dao.get(ProgressTargetType.BOOK, "old")!!.positionMs)
        assertEquals(999L, dao.get(ProgressTargetType.BOOK, "new")!!.positionMs)
        assertEquals(7L, dao.get(ProgressTargetType.EPISODE, "fresh")!!.positionMs)
    }

    @Test
    fun pulledProgressDoesNotOverwriteANewerPendingLocalWrite() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 5_000, durationMs = 10_000, isFinished = false)
        val local = time.now
        progressRows = listOf(row("b1", 100, local - 1_000, server = 1))
        engine().pull()
        assertEquals(5_000L, db.progressDao().get(ProgressTargetType.BOOK, "b1")!!.positionMs)
        assertEquals(1, db.outboxDao().count())
    }

    @Test
    fun pulledBookmarksUseNotOlderAndTombstonesWin() = runBlocking {
        val dao = db.bookmarkDao()
        dao.upsertIfNotOlder(bookmark("keep", at = 100, note = "mine").toEntity())
        dao.upsertIfNotOlder(bookmark("gone", at = 100).toEntity())
        bookmarkRows = listOf(
            bookmark("keep", at = 90, note = "stale"), // older: ignored
            bookmark("gone", at = 200, deleted = 200), // newer tombstone: wins
            bookmark("new", at = 10, note = "n"),
        )
        engine().pull()
        assertEquals("mine", dao.get("keep")!!.note)
        assertEquals(200L, dao.get("gone")!!.deletedAt)
        assertEquals(listOf("keep", "new"), dao.observeForItem("b1").first().map { it.id }.sorted())
    }

    @Test
    fun anOlderTombstoneDoesNotKillANewerBookmark() = runBlocking {
        db.bookmarkDao().upsertIfNotOlder(bookmark("a", at = 300, note = "alive").toEntity())
        bookmarkRows = listOf(bookmark("a", at = 200, deleted = 200))
        engine().pull()
        assertNull(db.bookmarkDao().get("a")!!.deletedAt)
    }

    @Test
    fun aPendingLocalDeleteIsNotResurrectedByAPull() = runBlocking {
        val w = writer()
        // The bookmark is unknown locally; only the outbox knows about the delete.
        w.enqueueBookmarkDelete("ghost")
        val deleteAt = time.now
        bookmarkRows = listOf(bookmark("ghost", at = deleteAt - 5_000, note = "old copy"))
        engine().pull()
        assertNull(db.bookmarkDao().get("ghost"))
        assertEquals(0, db.bookmarkDao().observeForItem("b1").first().size)
    }

    @Test
    fun aPendingLocalUpsertIsNotOverwrittenByAnOlderServerCopy() = runBlocking {
        writer().enqueueBookmarkUpsert("b1", 5, "local edit", id = "bm1")
        val at = time.now
        bookmarkRows = listOf(bookmark("bm1", at = at - 100, note = "server"))
        engine().pull()
        assertEquals("local edit", db.bookmarkDao().get("bm1")!!.note)
    }

    @Test
    fun anOldServerWithoutBookmarksEndpointIsSkippedQuietly() = runBlocking {
        bookmarks404 = true
        val e = engine()
        val r = e.pull()
        assertTrue(r is PullResult.Done)
        assertEquals(1, requestsTo("/api/bookmarks").size)
        e.pull()
        assertEquals(1, requestsTo("/api/bookmarks").size) // not asked again
        assertEquals(2, requestsTo("/api/progress").size)
    }

    @Test
    fun likedIdsAreReplacedAndUpdatedAtKept() = runBlocking {
        db.likesDao().like(listOf("old"))
        likeIds = listOf("t2", "t1")
        engine().pull()
        assertEquals(listOf("t2", "t1"), db.likesDao().getIds())
        assertEquals(42L, db.syncStateDao().getLong("likesUpdatedAt"))
    }

    @Test
    fun aPullFailureIsReportedAndKeepsTheCursor() = runBlocking {
        progressRows = listOf(row("a", 1, 10, server = 9_000))
        val e = engine()
        e.pull()
        handler = { error(500, "internal_error") }
        assertEquals(PullResult.Failed("internal_error"), e.pull())
        assertEquals(9_000L, progressSince())
    }

    @Test
    fun pullUnauthorized() = runBlocking {
        handler = { error(401, "unauthorized") }
        assertEquals(PullResult.Unauthorized, engine().pull())
    }

    // --- syncNow ---

    @Test
    fun syncNowFlushesBeforePulling() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        assertEquals(SyncResult.Done, engine().syncNow())
        val paths = requests.map { it.requestUrl!!.encodedPath }
        assertEquals("/api/sync", paths.first())
        assertTrue("/api/progress" in paths)
        assertNotNull(db.syncStateDao().getLong("lastSyncedAt"))
    }

    @Test
    fun syncNowDoesNothingWithoutATokenOrServer() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        assertEquals(SyncResult.Skipped, engine(allowed = false).syncNow())
        assertEquals(0, requests.size)
    }

    @Test
    fun syncNowReportsTransientFailureAsRetryAndSkipsThePull() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        handler = { error(503, "internal_error") }
        val r = engine().syncNow()
        assertTrue(r is SyncResult.Retry)
        assertEquals(0, requestsTo("/api/progress").size)
    }

    @Test
    fun syncNowReportsUnauthorized() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        handler = { error(401, "unauthorized") }
        assertEquals(SyncResult.Unauthorized, engine().syncNow())
    }

    @Test
    fun statusReportsPendingErrorAndLastSync() = runBlocking {
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        val e = engine()
        assertEquals(1, e.status.first().pending)
        handler = { error(503, "internal_error") }
        e.syncNow()
        e.status.first().let {
            assertEquals(1, it.pending)
            assertEquals("internal_error", it.lastError)
            assertNull(it.lastSyncedAt)
        }
        e.resetBackoff()
        handler = ::serve
        e.syncNow()
        e.status.first().let {
            assertEquals(0, it.pending)
            assertNull(it.lastError)
            assertEquals(time.now, it.lastSyncedAt)
        }
    }
}
