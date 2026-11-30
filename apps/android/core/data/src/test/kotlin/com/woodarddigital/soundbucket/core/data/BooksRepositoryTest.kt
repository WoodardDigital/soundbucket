package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.BookSort
import com.woodarddigital.soundbucket.core.database.dao.BookStatus
import com.woodarddigital.soundbucket.core.database.entity.ProgressEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ItemSummary
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BooksRepositoryTest : SyncTestBase() {
    private val gate by lazy { cache() }

    private fun repo() = RoomBooksRepository(
        itemsApi, db.bookDao(), db.bookmarkDao(), db.progressDao(), db.homeRowDao(), db.albumDao(), db.podcastDao(),
        db.outboxDao(), gate, time, db.syncStateDao(),
    )

    private fun item(id: String, title: String = id, progress: String = "", added: Long = 100) =
        """{"id":"$id","libraryId":"lib-b","title":"$title","authors":[{"id":"a-$id","name":"Author $id"}],""" +
            """"durationMs":3600000,"addedAt":$added$progress}"""

    private fun itemsBody(ids: List<String>, total: Int) =
        """{"items":[${ids.joinToString(",") { item(it) }}],"total":$total}"""

    private val q = BookListQuery()

    // --- Downloaded filter (A3) ---

    @Test
    fun theDownloadedFilterNeverAsksTheServerAndListsCompleteDownloadsOnly() = runBlocking {
        routes["/api/items"] = { json(itemsBody(listOf("b1", "b2", "b3"), 3)) }
        val r = repo()
        r.refreshList(q) // caches three books
        val before = requests.size
        db.downloadDao().upsert(
            com.woodarddigital.soundbucket.core.database.entity.DownloadEntity(
                "book:b2", "book", "b2", "b2", state = com.woodarddigital.soundbucket.core.database.entity.DownloadState.COMPLETE, addedAt = 1,
            ),
        )
        db.downloadDao().upsert(
            com.woodarddigital.soundbucket.core.database.entity.DownloadEntity(
                "book:b3", "book", "b3", "b3", state = com.woodarddigital.soundbucket.core.database.entity.DownloadState.DOWNLOADING, addedAt = 1,
            ),
        )
        val downloaded = q.copy(status = BookStatus.DOWNLOADED)
        assertEquals(RefreshResult.Ok(false), r.refreshList(downloaded, force = true))
        assertEquals(RefreshResult.Ok(false), r.loadMore(downloaded))
        assertEquals(before, requests.size)
        assertEquals(listOf("b2"), r.observeList(downloaded).first().map { it.id })
    }

    // --- TTL ---

    @Test
    fun freshCacheMakesNoRequestAndStaleOrForcedRefreshes() = runBlocking {
        routes["/api/items"] = { json(itemsBody(listOf("b1", "b2"), 2)) }
        val r = repo()
        assertEquals(RefreshResult.Ok(true), r.refreshList(q))
        assertEquals(1, requests.size)
        assertEquals(RefreshResult.Ok(false), r.refreshList(q)) // fresh
        assertEquals(1, requests.size)
        time.advance(Ttl.LIST_MS - 1)
        assertEquals(RefreshResult.Ok(false), r.refreshList(q))
        time.advance(2)
        assertEquals(RefreshResult.Ok(true), r.refreshList(q)) // stale
        assertEquals(2, requests.size)
        assertEquals(RefreshResult.Ok(true), r.refreshList(q, force = true)) // pull to refresh
        assertEquals(3, requests.size)
    }

    @Test
    fun differentQueriesAreCachedSeparately() = runBlocking {
        routes["/api/items"] = { json(itemsBody(listOf("b1"), 1)) }
        val r = repo()
        r.refreshList(q)
        r.refreshList(q.copy(sort = BookSort.TITLE))
        r.refreshList(q.copy(libraryId = "lib-b"))
        assertEquals(3, requests.size)
    }

    @Test
    fun failureKeepsCachedDataAndReportsError() = runBlocking {
        routes["/api/items"] = { json(itemsBody(listOf("b1", "b2"), 2)) }
        val r = repo()
        r.refreshList(q)
        routes["/api/items"] = { error(500, "internal_error") }
        val result = r.refreshList(q, force = true)
        assertEquals(RefreshResult.Error("internal_error", "internal_error", 500), result)
        assertEquals(listOf("b1", "b2").sorted(), r.observeList(q).first().map { it.id }.sorted())
    }

    @Test
    fun aFailedFetchDoesNotMakeTheCacheFresh() = runBlocking {
        routes["/api/items"] = { error(500, "internal_error") }
        val r = repo()
        assertTrue(r.refreshList(q) is RefreshResult.Error)
        routes["/api/items"] = { json(itemsBody(listOf("b1"), 1)) }
        assertEquals(RefreshResult.Ok(true), r.refreshList(q)) // not skipped by the TTL
    }

    @Test
    fun offlineIsReportedAndCacheKept() = runBlocking {
        routes["/api/items"] = { json(itemsBody(listOf("b1"), 1)) }
        val r = repo()
        r.refreshList(q)
        server.shutdown()
        assertEquals(RefreshResult.Offline, r.refreshList(q, force = true))
        assertEquals(1, r.observeList(q).first().size)
    }

    @Test
    fun unreadableResponseIsAnErrorNotACrash() = runBlocking {
        routes["/api/items"] = { json("""{"items": "nope"}""") }
        val result = repo().refreshList(q)
        assertTrue(result is RefreshResult.Error)
        assertEquals("bad_response", (result as RefreshResult.Error).code)
    }

    // --- query mapping and paging ---

    @Test
    fun queryIsSentToTheServer() = runBlocking {
        routes["/api/items"] = { json(itemsBody(emptyList(), 0)) }
        repo().refreshList(
            BookListQuery("lib-b", " dune ", BookSort.TITLE, false, BookStatus.IN_PROGRESS, pageSize = 200),
        )
        val u = requests.single().requestUrl!!
        assertEquals("lib-b", u.queryParameter("library"))
        assertEquals("dune", u.queryParameter("q"))
        assertEquals("title", u.queryParameter("sort"))
        assertEquals("asc", u.queryParameter("order"))
        assertEquals("inprogress", u.queryParameter("status"))
        assertEquals("200", u.queryParameter("limit"))
        assertEquals("0", u.queryParameter("offset"))
        assertEquals("book", u.queryParameter("kind"))
    }

    @Test
    fun allStatusLeavesTheParameterOut() = runBlocking {
        routes["/api/items"] = { json(itemsBody(emptyList(), 0)) }
        repo().refreshList(q)
        assertNull(requests.single().requestUrl!!.queryParameter("status"))
    }

    @Test
    fun loadMorePagesUntilTheTotal() = runBlocking {
        routes["/api/items"] = { req ->
            val offset = req.requestUrl!!.queryParameter("offset")!!.toInt()
            val ids = (offset until minOf(offset + 50, 120)).map { "b$it" }
            json(itemsBody(ids, 120))
        }
        val r = repo()
        assertEquals(PageInfo(null, 0), r.observePaging(q).first())
        r.refreshList(q)
        assertEquals(PageInfo(120, 50), r.observePaging(q).first())
        assertTrue(r.observePaging(q).first().hasMore)
        r.loadMore(q)
        r.loadMore(q)
        assertEquals(listOf("0", "50", "100"), requests.map { it.requestUrl!!.queryParameter("offset") })
        assertEquals(PageInfo(120, 120), r.observePaging(q).first())
        assertFalse(r.observePaging(q).first().hasMore)
        assertEquals(RefreshResult.Ok(false), r.loadMore(q)) // nothing left: no request
        assertEquals(3, requests.size)
        assertEquals(120, r.observeList(q).first().size)
    }

    @Test
    fun loadMoreBeforeAnyLoadStartsAtPageOne() = runBlocking {
        routes["/api/items"] = { json(itemsBody(listOf("b1"), 1)) }
        repo().loadMore(q)
        assertEquals("0", requests.single().requestUrl!!.queryParameter("offset"))
    }

    @Test
    fun refreshingPageOneResetsTheOffset() = runBlocking {
        routes["/api/items"] = { req ->
            val offset = req.requestUrl!!.queryParameter("offset")!!.toInt()
            json(itemsBody((offset until offset + 50).map { "b$it" }, 500))
        }
        val r = repo()
        r.refreshList(q)
        r.loadMore(q)
        r.refreshList(q, force = true)
        assertEquals(50, r.observePaging(q).first().loaded)
    }

    // --- room-backed list ---

    @Test
    fun statusFilterUsesTheProgressTable() = runBlocking {
        routes["/api/items"] = { json(itemsBody(listOf("new", "mid", "done"), 3)) }
        val r = repo()
        r.refreshList(q)
        db.progressDao().upsertIfNewer(ProgressEntity("book", "mid", 500, 1000, false, null, 5))
        db.progressDao().upsertIfNewer(ProgressEntity("book", "done", 1000, 1000, true, 6, 6))
        fun ids(s: BookStatus) = runBlocking { r.observeList(q.copy(status = s)).first().map { it.id } }
        assertEquals(listOf("mid"), ids(BookStatus.IN_PROGRESS))
        assertEquals(listOf("done"), ids(BookStatus.FINISHED))
        assertEquals(listOf("new"), ids(BookStatus.NOT_STARTED))
        assertEquals(3, ids(BookStatus.ALL).size)
    }

    @Test
    fun listItemsCarryAuthorsAndProgress() = runBlocking {
        routes["/api/items"] = { json(itemsBody(listOf("b1"), 1)) }
        val r = repo()
        r.refreshList(q)
        db.progressDao().upsertIfNewer(ProgressEntity("book", "b1", 500, 1000, false, null, 5))
        val b = r.observeList(q).first().single()
        assertEquals("Author b1", b.authors.single().name)
        assertEquals(500L, b.progress!!.positionMs)
    }

    @Test
    fun listProgressFromTheServerIsMergedButNeverOverNewerLocalWrites() = runBlocking {
        db.progressDao().upsertIfNewer(ProgressEntity("book", "b1", 9000, 10_000, false, null, 500))
        val stale = ""","progress":{"positionMs":10,"durationMs":10000,"isFinished":false,"updatedAt":400}"""
        val fresh = ""","progress":{"positionMs":20,"durationMs":10000,"isFinished":false,"updatedAt":600}"""
        routes["/api/items"] = { json("""{"items":[${item("b1", progress = stale)},${item("b2", progress = fresh)}],"total":2}""") }
        repo().refreshList(q)
        assertEquals(9000L, db.progressDao().get(ProgressTargetType.BOOK, "b1")!!.positionMs)
        assertEquals(20L, db.progressDao().get(ProgressTargetType.BOOK, "b2")!!.positionMs)
    }

    // --- detail ---

    private val detailBody = """
        {"id":"b1","libraryId":"lib-b","title":"Dune","durationMs":3600000,"addedAt":100,"canDownload":true,
         "description":"Spice.","files":[{"id":"f1","idx":0,"offsetMs":0,"durationMs":3600000,"size":99,"bitrate":64000,"downloadPath":"/d"}],
         "chapters":[{"idx":0,"startMs":0,"endMs":1000,"title":"One"},{"idx":1,"startMs":1000,"endMs":3600000,"title":"Two"}],
         "bookmarks":[{"id":"bm1","itemId":"b1","positionMs":5,"note":"n","createdAt":1,"updatedAt":1}],
         "progress":{"positionMs":1500,"durationMs":3600000,"isFinished":false,"updatedAt":50}}
    """.trimIndent()

    @Test
    fun detailIsStoredAndObservedWithFilesChaptersBookmarksAndProgress() = runBlocking {
        routes["/api/items/b1"] = { json(detailBody) }
        val r = repo()
        assertNull(r.observeDetail("b1").first())
        assertEquals(RefreshResult.Ok(true), r.refreshDetail("b1"))
        val d = r.observeDetail("b1").first()!!
        assertTrue(d.hasDetail)
        assertEquals("Spice.", d.item.description)
        assertEquals(64000L, d.item.files.single().bitrate)
        assertEquals(listOf("One", "Two"), d.item.chapters.map { it.title })
        assertEquals(listOf("bm1"), d.item.bookmarks.map { it.id })
        assertEquals(1500L, d.item.progress!!.positionMs)
        assertEquals(2, r.chapterNumber("b1", 2000))
        assertEquals(RefreshResult.Ok(false), r.refreshDetail("b1")) // TTL
    }

    @Test
    fun aListOnlyBookHasNoDetailYet() = runBlocking {
        routes["/api/items"] = { json(itemsBody(listOf("b1"), 1)) }
        val r = repo()
        r.refreshList(q)
        assertFalse(r.observeDetail("b1").first()!!.hasDetail)
    }

    @Test
    fun listRefreshKeepsCachedDetail() = runBlocking {
        routes["/api/items/b1"] = { json(detailBody) }
        routes["/api/items"] = { json(itemsBody(listOf("b1"), 1)) }
        val r = repo()
        r.refreshDetail("b1")
        r.refreshList(q)
        assertTrue(r.observeDetail("b1").first()!!.hasDetail)
    }

    @Test
    fun detailRefreshRemovesBookmarksDeletedElsewhereButKeepsPendingOnes() = runBlocking {
        val bm = db.bookmarkDao()
        bm.upsertIfNotOlder(com.woodarddigital.soundbucket.core.database.entity.BookmarkEntity("deleted-elsewhere", "b1", 1, "", 1, 1))
        writer().enqueueBookmarkUpsert("b1", 9, "unsynced", id = "pending")
        routes["/api/items/b1"] = { json(detailBody) }
        repo().refreshDetail("b1")
        assertNull(bm.get("deleted-elsewhere"))
        assertNotNull(bm.get("pending"))
        assertNotNull(bm.get("bm1"))
    }

    @Test
    fun detailRefreshDoesNotResurrectABookmarkWithANewerPendingDelete() = runBlocking {
        val w = writer()
        w.enqueueBookmarkDelete("bm1") // newer than the server copy's updatedAt = 1
        routes["/api/items/b1"] = { json(detailBody) }
        repo().refreshDetail("b1")
        assertNull(db.bookmarkDao().get("bm1")?.takeIf { it.deletedAt == null })
        assertTrue(repo().observeDetail("b1").first()!!.item.bookmarks.isEmpty())
    }

    @Test
    fun notFoundIsReportedAndCacheKept() = runBlocking {
        routes["/api/items"] = { json(itemsBody(listOf("b1"), 1)) }
        val r = repo()
        r.refreshList(q)
        routes["/api/items/b1"] = { error(404, "not_found") }
        assertEquals(RefreshResult.Error("not_found", "not_found", 404), r.refreshDetail("b1"))
        assertNotNull(r.observeDetail("b1").first())
    }

    // --- home ---

    private val homeBody = """
        {"continueListening":[
           ${item("b1", progress = ""","progress":{"positionMs":100,"durationMs":3600000,"isFinished":false,"updatedAt":10}""")},
           {"kind":"episode","id":"e1","podcastId":"p1","podcastTitle":"Show","libraryId":"lib-p","title":"Ep","pubDate":5,
            "progress":{"positionMs":50,"durationMs":1000,"isFinished":false,"updatedAt":20}},
           ${item("b2", progress = ""","progress":{"positionMs":300,"durationMs":3600000,"isFinished":false,"updatedAt":5}""")}],
         "recentlyAdded":[${item("b3")},{"kind":"album","id":"al1","libraryId":"lib-m","title":"Alb","albumArtist":{"id":"ar","name":"Art"}}],
         "shortcuts":[{"kind":"liked","id":"liked","title":"Liked Songs"}],
         "newEpisodes":[{"kind":"episode","id":"e2","podcastId":"p1","libraryId":"lib-p","title":"New","pubDate":6}]}
    """.trimIndent()

    @Test
    fun homeIsCachedAsJsonWithTheServerRows() = runBlocking {
        routes["/api/home"] = { json(homeBody) }
        val r = repo()
        assertNull(r.observeHome().first())
        r.refreshHome()
        val h = r.observeHome().first()!!
        assertEquals(3, h.continueListening.size)
        assertEquals(listOf("b3", "al1"), h.recentlyAdded.map { (it as? ItemSummary)?.id ?: (it as com.woodarddigital.soundbucket.core.model.AlbumSummary).id })
        assertEquals("liked", h.shortcuts.single().kind)
        assertEquals("e2", h.newEpisodes.single().id)
        assertEquals(RefreshResult.Ok(false), r.refreshHome())
        time.advance(Ttl.HOME_MS)
        assertEquals(RefreshResult.Ok(true), r.refreshHome())
        // The summaries also landed in Room for the detail screens.
        assertNotNull(db.bookDao().getById("b1"))
        assertNotNull(db.podcastDao().getEpisode("e1"))
    }

    @Test
    fun continueListeningShowsLiveProgressNewestFirstAndDropsFinished() = runBlocking {
        routes["/api/home"] = { json(homeBody) }
        val r = repo()
        r.refreshHome()
        // Listening to b2 locally (newer than everything on the home row), finishing the episode.
        db.progressDao().upsertIfNewer(ProgressEntity("book", "b2", 777, 3600000, false, null, 99))
        db.progressDao().upsertIfNewer(ProgressEntity("episode", "e1", 1000, 1000, true, 30, 30))
        val rows = r.observeHome().first()!!.continueListening
        assertEquals(listOf("b2", "b1"), rows.map { (it as ItemSummary).id })
        assertEquals(777L, (rows[0] as ItemSummary).progress!!.positionMs)
        assertTrue(rows.none { it is EpisodeSummary })
    }

    @Test
    fun homeFailureKeepsTheStoredHome() = runBlocking {
        routes["/api/home"] = { json(homeBody) }
        val r = repo()
        r.refreshHome()
        routes["/api/home"] = { error(500, "internal_error") }
        assertTrue(r.refreshHome(force = true) is RefreshResult.Error)
        assertNotNull(r.observeHome().first())
    }

    @Test
    fun unknownHomeEntryKindsAreSkippedNotFatal() = runBlocking {
        routes["/api/home"] = { json("""{"continueListening":[{"kind":"hologram","id":"x"},${item("b1")}],"recentlyAdded":[],"shortcuts":[],"newEpisodes":[]}""") }
        val r = repo()
        r.refreshHome()
        assertEquals(1, r.observeHome().first()!!.continueListening.size)
    }

    @Test
    fun observeProgressEmitsLocalWrites() = runBlocking {
        val r = repo()
        assertNull(r.observeProgress("b1").first())
        writer().enqueueProgress("b1", positionMs = 42, durationMs = 100, isFinished = false)
        assertEquals(42L, r.observeProgress("b1").first()!!.positionMs)
    }
}
