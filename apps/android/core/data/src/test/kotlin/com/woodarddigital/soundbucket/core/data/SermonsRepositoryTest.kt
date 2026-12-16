package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.SermonStatus
import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import com.woodarddigital.soundbucket.core.database.entity.LibraryEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressTargetType
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SermonsRepositoryTest : SyncTestBase() {
    private val gate by lazy { cache() }

    private fun repo() = RoomSermonsRepository(
        sermonsApi, db.sermonDao(), db.bookDao(), db.progressDao(), writer(), db.syncStateDao(), gate, time,
    )

    private fun sermonJson(
        id: String,
        title: String = "Sermon $id",
        preachedOn: String? = "2001-05-06",
        added: Long = 100,
        progress: String = "",
        series: String = """{"id":"s1","name":"Romans","position":2}""",
    ) = """{"id":"$id","libraryId":"lib-s","title":"$title","preacher":{"id":"p1","name":"Pastor Example"},""" +
        """"series":$series,"preachedOn":${preachedOn?.let { "\"$it\"" }},"durationMs":2520000,""" +
        """"coverUrl":"/api/items/$id/cover?size=thumb&v=h$id","addedAt":$added$progress}"""

    private fun listBody(ids: List<String>, total: Int = ids.size, extra: String = "") =
        """{"items":[${ids.joinToString(",") { sermonJson(it) }}],"total":$total,""" +
            """"facets":{"preachers":[{"id":"p1","name":"Pastor Example","count":$total}],""" +
            """"series":[{"id":"s1","name":"Romans","preacherId":"p1","count":2}]}$extra}"""

    private val q = SermonListQuery()

    // --- list ---

    @Test
    fun firstPageStoresRowsWithTheirProgressAndTheFacets() = runBlocking {
        routes["/api/sermons"] = {
            json(
                """{"items":[${sermonJson("a", progress = ""","progress":{"positionMs":1000,"durationMs":2520000,"played":false,"updatedAt":5000}""")}],""" +
                    """"total":1,"facets":{"preachers":[{"id":"p1","name":"Pastor Example","count":1}],"series":[]}}""",
            )
        }
        val r = repo()
        assertEquals(RefreshResult.Ok(true), r.refreshList(q))
        val row = r.observeList(q).first().single()
        assertEquals("Sermon a", row.title)
        assertEquals("Pastor Example", row.preacher?.name)
        assertEquals(2.0, row.series?.position)
        assertEquals("ha", row.coverHash)
        assertEquals(1000L, row.progress?.positionMs)
        assertFalse(row.progress!!.played)
        assertEquals(listOf("Pastor Example"), r.observeFacets(null).first().preachers.map { it.name })
        assertEquals(PageInfo(1, 1), r.observePaging(q).first())
        val request = requestsTo("/api/sermons").single().requestUrl!!
        assertEquals("newest", request.queryParameter("sort"))
        assertEquals("50", request.queryParameter("limit"))
        assertEquals("0", request.queryParameter("offset"))
        assertNull(request.queryParameter("status"))
    }

    @Test
    fun filtersGoToTheServerAndEachQueryHasItsOwnPaging() = runBlocking {
        routes["/api/sermons"] = { json(listBody(listOf("a"))) }
        val r = repo()
        val filtered = SermonListQuery(preacherId = "p1", seriesId = "s1", query = " Grace ", status = SermonStatus.IN_PROGRESS)
        r.refreshList(filtered)
        val url = requestsTo("/api/sermons").single().requestUrl!!
        assertEquals("p1", url.queryParameter("preacher"))
        assertEquals("s1", url.queryParameter("series"))
        assertEquals("Grace", url.queryParameter("q"))
        assertEquals("inprogress", url.queryParameter("status"))
        assertEquals(PageInfo(null, 0), r.observePaging(q).first())
        assertEquals(PageInfo(1, 1), r.observePaging(filtered).first())
        // The preacher scope has its own chips.
        assertEquals(1, r.observeFacets("p1").first().preachers.size)
        assertEquals(0, r.observeFacets(null).first().preachers.size)
    }

    @Test
    fun freshCacheMakesNoRequestAndForceDoes() = runBlocking {
        routes["/api/sermons"] = { json(listBody(listOf("a", "b"))) }
        val r = repo()
        assertEquals(RefreshResult.Ok(true), r.refreshList(q))
        assertEquals(RefreshResult.Ok(false), r.refreshList(q))
        assertEquals(1, requests.size)
        time.advance(Ttl.LIST_MS + 1)
        assertEquals(RefreshResult.Ok(true), r.refreshList(q))
        assertEquals(RefreshResult.Ok(true), r.refreshList(q, force = true))
        assertEquals(3, requests.size)
    }

    @Test
    fun theListIsNewestPreachedFirstThenNewestAddedWithUndatedLast() = runBlocking {
        routes["/api/sermons"] = {
            json(
                """{"items":[${sermonJson("old", preachedOn = "1999")},${sermonJson("none", preachedOn = null, added = 900)},""" +
                    """${sermonJson("new", preachedOn = "2010-01-02")},${sermonJson("tie1", preachedOn = "2010-01-02", added = 1)},""" +
                    """${sermonJson("tie2", preachedOn = "2010-01-02", added = 50)}],"total":5}""",
            )
        }
        val r = repo()
        r.refreshList(q)
        // 2010 dates first (the later-added of equal dates first, then id order), the bare year, then the undated one.
        assertEquals(listOf("new", "tie2", "tie1", "old", "none"), r.observeList(q).first().map { it.id })
    }

    @Test
    fun localFiltersWorkOfflineOverTheCache() = runBlocking {
        routes["/api/sermons"] = {
            json(
                """{"items":[${sermonJson("a", progress = ""","progress":{"positionMs":5,"durationMs":100,"played":false,"updatedAt":1}""")},""" +
                    """${sermonJson("b", progress = ""","progress":{"positionMs":100,"durationMs":100,"played":true,"updatedAt":1}""")},""" +
                    """${sermonJson("c", title = "Grace", series = "null")}],"total":3}""",
            )
        }
        val r = repo()
        r.refreshList(q)
        // Each query lists its own members, so each one is loaded once (the local filters then apply over them).
        suspend fun ids(query: SermonListQuery): Set<String> {
            if (query.status != SermonStatus.DOWNLOADED) r.refreshList(query, force = true)
            return r.observeList(query).first().map { it.id }.toSet()
        }
        assertEquals(setOf("a"), ids(q.copy(status = SermonStatus.IN_PROGRESS)))
        assertEquals(setOf("b"), ids(q.copy(status = SermonStatus.PLAYED)))
        assertEquals(setOf("c"), ids(q.copy(status = SermonStatus.UNPLAYED)))
        assertEquals(setOf("c"), ids(q.copy(query = "grace")))
        assertEquals(setOf("a", "b", "c"), ids(q.copy(preacherId = "p1")))
        assertEquals(setOf("a", "b"), ids(q.copy(seriesId = "s1")))
        // Downloaded: local only, no request.
        db.downloadDao().upsert(DownloadEntity("book:b", "book", "b", "b", state = DownloadState.COMPLETE, addedAt = 1))
        val before = requests.size
        val downloaded = q.copy(status = SermonStatus.DOWNLOADED)
        assertEquals(RefreshResult.Ok(false), r.refreshList(downloaded, force = true))
        assertEquals(RefreshResult.Ok(false), r.loadMore(downloaded))
        assertEquals(before, requests.size)
        assertEquals(setOf("b"), ids(downloaded))
    }

    @Test
    fun aFirstPageRefreshPrunesWhatTheServerNoLongerReturns() = runBlocking {
        var ids = listOf("a", "b", "c")
        routes["/api/sermons"] = { json(listBody(ids)) }
        val r = repo()
        r.refreshList(q)
        assertEquals(3, r.observeList(q).first().size)
        ids = listOf("a", "c")
        r.refreshList(q, force = true)
        assertEquals(setOf("a", "c"), r.observeList(q).first().map { it.id }.toSet())
        assertNull(db.sermonDao().getById("b"))
    }

    @Test
    fun pruningKeepsDownloadedSermonsAndRowsAnotherQueryStillLists() = runBlocking {
        var ids = listOf("a", "b", "c")
        routes["/api/sermons"] = { r ->
            if (r.requestUrl!!.queryParameter("series") != null) json(listBody(listOf("c"))) else json(listBody(ids))
        }
        val r = repo()
        r.refreshList(q)
        r.refreshList(q.copy(seriesId = "s1"))
        db.downloadDao().upsert(DownloadEntity("book:b", "book", "b", "b", state = DownloadState.COMPLETE, addedAt = 1))
        ids = listOf("a")
        r.refreshList(q, force = true)
        // b is downloaded so it stays. c is only kept alive by the series query: it is not part of the main list.
        assertEquals(setOf("a", "b"), r.observeList(q).first().map { it.id }.toSet())
        assertEquals(setOf("c"), r.observeList(q.copy(seriesId = "s1")).first().map { it.id }.toSet() - "b")
        assertNotNull(db.sermonDao().getById("c"))
    }

    @Test
    fun aRefreshOfPageOneDoesNotPruneThePagesAfterIt() = runBlocking {
        val all = (1..120).map { "s%03d".format(it) }
        routes["/api/sermons"] = { req ->
            val u = req.requestUrl!!
            val offset = u.queryParameter("offset")!!.toInt()
            val limit = u.queryParameter("limit")!!.toInt()
            json(listBody(all.drop(offset).take(limit), total = all.size))
        }
        val r = repo()
        r.refreshList(q)
        assertEquals(PageInfo(120, 50), r.observePaging(q).first())
        r.loadMore(q)
        assertEquals(PageInfo(120, 100), r.observePaging(q).first())
        assertEquals("50", requestsTo("/api/sermons").last().requestUrl!!.queryParameter("offset"))
        r.refreshList(q, force = true)
        // Page one came back whole again; the rows from page two are still cached until they are reloaded.
        assertEquals(100, r.observeList(q).first().size)
        assertEquals(PageInfo(120, 50), r.observePaging(q).first())
        r.loadMore(q)
        r.loadMore(q)
        assertEquals(120, r.observeList(q).first().size)
        assertEquals(RefreshResult.Ok(false), r.loadMore(q))
    }

    // --- detail and playback rows ---

    private fun detailBody(id: String = "a", canDownload: Boolean = true, progress: String = "") =
        sermonJson(id, progress = progress).removeSuffix("}") +
            ""","canDownload":$canDownload,"files":[{"id":"f1","idx":0,"durationMs":2520000,"size":25000000,"mime":"audio/mpeg",""" +
            """"downloadPath":"/api/items/$id/files/f1/download"}]}"""

    @Test
    fun detailStoresTheSermonAndTheBookRowsPlaybackAndDownloadsRead() = runBlocking {
        routes["/api/sermons/a"] = { json(detailBody(progress = ""","progress":{"positionMs":9,"durationMs":2520000,"played":false,"updatedAt":7}""")) }
        val r = repo()
        assertNull(r.observeDetail("a").first())
        assertEquals(RefreshResult.Ok(true), r.refreshDetail("a"))
        val d = r.observeDetail("a").first()!!
        assertTrue(d.hasDetail)
        assertTrue(d.sermon.canDownload)
        assertEquals(25_000_000L, d.sizeBytes)
        assertEquals(9L, d.sermon.progress?.positionMs)
        // The book machinery's copy: files for the player and the planner, the preacher as the author, can-download set.
        val book = db.bookDao().getById("a")!!
        assertEquals("Pastor Example", book.authorsText)
        assertEquals(true, book.canDownload)
        assertNotNull(book.detailFetchedAt)
        assertEquals(listOf("f1"), db.bookDao().getFiles("a").map { it.id })
        assertEquals(9L, db.progressDao().get(ProgressTargetType.BOOK, "a")?.positionMs)
        // Fresh: no second request.
        assertEquals(RefreshResult.Ok(false), r.refreshDetail("a"))
        assertEquals(1, requests.size)
    }

    @Test
    fun aListRowIsNotDetailUntilTheDetailIsFetched() = runBlocking {
        routes["/api/sermons"] = { json(listBody(listOf("a"))) }
        val r = repo()
        r.refreshList(q)
        assertFalse(r.observeDetail("a").first()!!.hasDetail)
        assertTrue(r.isSermon("a"))
        assertFalse(r.isSermon("nope"))
        // Refreshing the list again never wipes what the detail stored.
        routes["/api/sermons/a"] = { json(detailBody()) }
        r.refreshDetail("a")
        r.refreshList(q, force = true)
        assertTrue(r.observeDetail("a").first()!!.hasDetail)
        assertTrue(r.observeDetail("a").first()!!.sermon.canDownload)
    }

    @Test
    fun aMissingSermonIsAnErrorWithItsStatus() = runBlocking {
        val result = repo().refreshDetail("zzz")
        assertTrue(result is RefreshResult.Error && result.status == 404)
    }

    @Test
    fun theBooksListNeverShowsASermonsPlaybackRow() = runBlocking {
        routes["/api/sermons/a"] = { json(detailBody()) }
        db.libraryDao().upsertAll(
            listOf(
                LibraryEntity("lib-s", "Messages", "book", "member", canDownload = true, bookLayout = "sermons"),
                LibraryEntity("lib-b", "Books", "book", "member", canDownload = true),
            ),
        )
        repo().refreshDetail("a")
        assertNotNull(db.bookDao().getById("a"))
        assertTrue(db.bookDao().observeList().first().isEmpty())
    }

    @Test
    fun aBookIdThatIsASermonRefreshesThroughTheSermonRoute() = runBlocking {
        routes["/api/sermons/a"] = { json(detailBody()) }
        val books = RoomBooksRepository(
            itemsApi, db.bookDao(), db.bookmarkDao(), db.progressDao(), db.homeRowDao(), db.albumDao(), db.podcastDao(),
            db.outboxDao(), gate, time, db.syncStateDao(),
        )
        val sermons = repo()
        // Not cached yet: the book route says 404, so the sermon route is tried.
        assertTrue(refreshBookOrSermon(books, sermons, "a", force = true).isSuccess)
        assertEquals(listOf("f1"), db.bookDao().getFiles("a").map { it.id })
        // Known now: the book route is not asked again.
        val itemRequests = requestsTo("/api/items/a").size
        assertTrue(refreshBookOrSermon(books, sermons, "a", force = true).isSuccess)
        assertEquals(itemRequests, requestsTo("/api/items/a").size)
        // An id that is neither stays the book route's 404.
        val missing = refreshBookOrSermon(books, sermons, "ghost", force = true)
        assertTrue(missing is RefreshResult.Error && missing.status == 404)
    }

    // --- Home ---

    @Test
    fun aSermonHomeCardKeepsItsProgressAndKindButNeverBecomesABook() = runBlocking {
        routes["/api/home"] = {
            json(
                """{"continueListening":[{"kind":"sermon","id":"a","libraryId":"lib-s","title":"Grace","preacher":{"id":"p1","name":"Pastor Example"},""" +
                    """"series":{"id":"s1","name":"Romans","position":2},"preachedOn":"1985","durationMs":2520000,"coverUrl":null,""" +
                    """"progress":{"positionMs":100,"durationMs":2520000,"played":false,"updatedAt":9},"addedAt":1}],""" +
                    """"recentlyAdded":[],"shortcuts":[],"newEpisodes":[]}""",
            )
        }
        val books = RoomBooksRepository(
            itemsApi, db.bookDao(), db.bookmarkDao(), db.progressDao(), db.homeRowDao(), db.albumDao(), db.podcastDao(),
            db.outboxDao(), gate, time, db.syncStateDao(),
        )
        assertEquals(RefreshResult.Ok(true), books.refreshHome())
        assertNull(db.bookDao().getById("a"))
        assertEquals(100L, db.progressDao().get(ProgressTargetType.BOOK, "a")?.positionMs)
        // Read back from the cache: still a sermon card, with the live progress laid over it.
        val card = books.observeHome().first()!!.continueListening.single() as com.woodarddigital.soundbucket.core.model.SermonSummary
        assertEquals("Pastor Example", card.preacher?.name)
        assertEquals(100L, card.progress?.positionMs)
        // Played here: the card drops out of Continue Listening, as a finished book does.
        writer().enqueueProgress("a", positionMs = 2_520_000, durationMs = 2_520_000, isFinished = true)
        assertTrue(books.observeHome().first()!!.continueListening.isEmpty())
    }

    // --- played ---

    private suspend fun seed(r: RoomSermonsRepository) {
        routes["/api/sermons/a"] = { json(detailBody()) }
        r.refreshDetail("a")
    }

    @Test
    fun markPlayedAsksTheServerAndStoresItsAnswerForThePlayer() = runBlocking {
        val r = repo()
        seed(r)
        routes["/api/sermons/a/played"] = { json("""{"positionMs":2520000,"durationMs":2520000,"played":true,"updatedAt":${time.now + 10}}""") }
        assertEquals(RefreshResult.Ok(true), r.setPlayed("a", true))
        assertEquals("""{"played":true}""", requestsTo("/api/sermons/a/played").single().body.readUtf8())
        val p = db.progressDao().get(ProgressTargetType.BOOK, "a")!!
        assertTrue(p.isFinished)
        assertEquals(2_520_000L, p.positionMs)
        assertTrue(r.observeDetail("a").first()!!.sermon.progress!!.played)
        assertEquals(0, db.outboxDao().count())

        routes["/api/sermons/a/played"] = { json("""{"positionMs":0,"durationMs":2520000,"played":false,"updatedAt":${time.now + 20}}""") }
        assertEquals(RefreshResult.Ok(true), r.setPlayed("a", false))
        val after = db.progressDao().get(ProgressTargetType.BOOK, "a")!!
        assertFalse(after.isFinished)
        assertEquals(0L, after.positionMs)
    }

    @Test
    fun theTapWinsOverANewerLocalPositionAndAnOlderServerClock() = runBlocking {
        val r = repo()
        seed(r)
        // The player saved a position a moment ago; the server's answer carries an older stamp than that.
        writer().enqueueProgress("a", positionMs = 777, durationMs = 2_520_000, isFinished = false)
        val saved = db.progressDao().get(ProgressTargetType.BOOK, "a")!!
        routes["/api/sermons/a/played"] = { json("""{"positionMs":2520000,"durationMs":2520000,"played":true,"updatedAt":${saved.clientUpdatedAt - 500}}""") }
        r.setPlayed("a", true)
        assertTrue(db.progressDao().get(ProgressTargetType.BOOK, "a")!!.isFinished)
    }

    @Test
    fun markPlayedOfflineIsWrittenThroughTheProgressOutbox() = runBlocking {
        val r = repo()
        seed(r)
        server.shutdown() // nothing answers: a connection failure, as with no network
        assertEquals(RefreshResult.Ok(true), r.setPlayed("a", true))
        val p = db.progressDao().get(ProgressTargetType.BOOK, "a")!!
        assertTrue(p.isFinished)
        assertEquals(2_520_000L, p.positionMs)
        assertEquals(1, db.outboxDao().count())
        assertEquals(1, trigger.requests)
        assertEquals(RefreshResult.Ok(true), r.setPlayed("a", false))
        assertFalse(db.progressDao().get(ProgressTargetType.BOOK, "a")!!.isFinished)
        assertEquals(0L, db.progressDao().get(ProgressTargetType.BOOK, "a")!!.positionMs)
        // Same dedupe key: one pending write, the latest.
        assertEquals(1, db.outboxDao().count())
    }

    @Test
    fun aRefusedToggleIsReportedAndChangesNothing() = runBlocking {
        val r = repo()
        seed(r)
        routes["/api/sermons/a/played"] = { error(403, "forbidden") }
        val result = r.setPlayed("a", true)
        assertTrue(result is RefreshResult.Error && result.status == 403)
        assertNull(db.progressDao().get(ProgressTargetType.BOOK, "a"))
        assertEquals(0, db.outboxDao().count())
    }
}
