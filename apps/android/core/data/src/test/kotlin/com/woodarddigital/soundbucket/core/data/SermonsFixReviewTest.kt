package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.SermonStatus
import com.woodarddigital.soundbucket.core.database.entity.DownloadEntity
import com.woodarddigital.soundbucket.core.database.entity.DownloadState
import com.woodarddigital.soundbucket.core.database.entity.SermonEntity
import com.woodarddigital.soundbucket.core.model.SermonDetail
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Second review pass: the fixes themselves. The book route's sermon fallback, the list that now shows only the
 * query's own members, and the rows the 5 -> 6 migration seeds for downloaded sermons.
 */
class SermonsFixReviewTest : SyncTestBase() {
    private val gate by lazy { cache() }

    private fun sermons() = RoomSermonsRepository(
        sermonsApi, db.sermonDao(), db.bookDao(), db.progressDao(), writer(), db.syncStateDao(), gate, time,
    )

    /** As Hilt builds it: with the sermons table. */
    private fun books() = RoomBooksRepository(
        itemsApi, db.bookDao(), db.bookmarkDao(), db.progressDao(), db.homeRowDao(), db.albumDao(), db.podcastDao(),
        db.outboxDao(), gate, time, db.syncStateDao(), db.sermonDao(),
    )

    private fun fixture(name: String): String =
        checkNotNull(javaClass.classLoader?.getResource("sermons-contract/$name.json")).readText()

    private fun sermonJson(id: String) =
        """{"id":"$id","libraryId":"lib-s","title":"Sermon $id","preacher":{"id":"p1","name":"Pastor Example"},"series":null,""" +
            """"preachedOn":"2001-05-06","durationMs":2520000,"coverUrl":null,"coverHash":null,"progress":null,"addedAt":100}"""

    private fun body(ids: List<String>, total: Int = ids.size) =
        """{"items":[${ids.joinToString(",") { sermonJson(it) }}],"total":$total,"facets":{"preachers":[],"series":[]}}"""

    // --- the book route's fallback ---

    /**
     * `BookDetailViewModel` calls `books.refreshDetail(id)`; for a sermon id the repository now fetches the sermon. That
     * must leave the phone knowing it is a sermon (so the screen redirects) and must not add a book to any Books list,
     * even though the phone has no library row saying the library is a sermons one.
     */
    @Test
    fun theBookRoutesFallbackStoresASermonNotABook() = runBlocking {
        val detail = SoundBucketJson.decodeFromString(SermonDetail.serializer(), fixture("sermon-detail"))
        val id = detail.id
        routes["/api/sermons/$id"] = { json(fixture("sermon-detail")) }
        routes["/api/items/$id"] = { error(404, "not_found") }
        val b = books()
        val s = sermons()
        assertTrue(b.refreshDetail(id).isSuccess)
        assertTrue("the redirect needs the sermons row", s.isSermon(id))
        assertEquals("Pastor Example", s.observeDetail(id).first()?.sermon?.preacher?.name)
        assertTrue(s.observeDetail(id).first()!!.hasDetail)
        assertTrue(b.observeList(BookListQuery()).first().isEmpty())
        assertTrue(b.observeList(BookListQuery(query = "Faith")).first().isEmpty())
        assertTrue(db.bookDao().search("Faith").isEmpty())
        // The sermon it stored is not listed in Sermons either until a list says so (it is nobody's member).
        assertTrue(s.observeList(SermonListQuery()).first().isEmpty())
    }

    @Test
    fun theFallbackKeepsTheBooksOwn404ForAnIdThatIsNeither() = runBlocking {
        val r = books().refreshDetail("ghost")
        assertTrue(r is RefreshResult.Error && r.status == 404)
        assertFalse(sermons().isSermon("ghost"))
        assertNull(db.bookDao().getById("ghost"))
    }

    // --- the list by its own members ---

    @Test
    fun withNoConnectionTheListStillShowsWhatWasLoadedAndTheDownloadedFilterWorks() = runBlocking {
        routes["/api/sermons"] = { json(body(listOf("a", "b", "c"))) }
        val s = sermons()
        s.refreshList(SermonListQuery())
        db.downloadDao().upsert(DownloadEntity("book:b", "book", "b", "b", state = DownloadState.COMPLETE, addedAt = 1))
        server.shutdown()
        time.advance(Ttl.LIST_MS + 1)
        s.refreshList(SermonListQuery())
        assertEquals(setOf("a", "b", "c"), s.observeList(SermonListQuery()).first().map { it.id }.toSet())
        assertEquals(listOf("b"), s.observeList(SermonListQuery(status = SermonStatus.DOWNLOADED)).first().map { it.id })
        // A search typed with no connection was never loaded: it shows what can be played, the downloads that match.
        assertEquals(listOf("b"), s.observeList(SermonListQuery(query = "Sermon")).first().map { it.id })
        assertEquals(emptyList<String>(), s.observeList(SermonListQuery(query = "nothing")).first().map { it.id })
    }

    @Test
    fun aDownloadedSermonNoListHasLoadedIsStillListed() = runBlocking {
        // Right after the upgrade: the migration seeded the row, nothing is a member of any list yet.
        db.sermonDao().upsert(
            SermonEntity("s-dl", "lib-s", "Faith", null, "Pastor Example", null, null, null, null, 2_520_000, "h", 100, true, 5000),
        )
        db.downloadDao().upsert(DownloadEntity("book:s-dl", "book", "s-dl", "Faith", state = DownloadState.COMPLETE, addedAt = 1))
        val s = sermons()
        assertEquals(listOf("s-dl"), s.observeList(SermonListQuery()).first().map { it.id })
        assertEquals(listOf("s-dl"), s.observeList(SermonListQuery(status = SermonStatus.DOWNLOADED)).first().map { it.id })
    }

    /**
     * The row the migration seeds has the preacher's name (from the book's author text) and no preacher id. The name is
     * all the phone has until it is online again, so it has to show.
     */
    @Test
    fun aSeededDownloadedSermonShowsItsPreacherBeforeTheFirstRefresh() = runBlocking {
        db.sermonDao().upsert(
            SermonEntity("s-dl", "lib-s", "Faith", null, "Pastor Example", null, null, null, null, 2_520_000, "h", 100, true, 5000),
        )
        db.downloadDao().upsert(DownloadEntity("book:s-dl", "book", "s-dl", "Faith", state = DownloadState.COMPLETE, addedAt = 1))
        val s = sermons()
        assertEquals("Pastor Example", s.observeList(SermonListQuery()).first().single().preacher?.name)
        assertEquals("Pastor Example", s.observeDetail("s-dl").first()?.sermon?.preacher?.name)
    }

    /**
     * Two pages are loaded, then a new sermon is added on the server and page one is refreshed. Every sermon that was on
     * screen and is still on the server must still be on screen: the one that slid from page one to page two included.
     */
    @Test
    fun aPageOneRefreshAfterANewSermonLeavesNoHoleInTheList() = runBlocking {
        var all = (1..120).map { "s%03d".format(it) }
        routes["/api/sermons"] = { req ->
            val u = req.requestUrl!!
            val offset = u.queryParameter("offset")!!.toInt()
            val limit = u.queryParameter("limit")!!.toInt()
            json(body(all.drop(offset).take(limit), total = all.size))
        }
        val s = sermons()
        val q = SermonListQuery()
        s.refreshList(q)
        s.loadMore(q)
        val before = s.observeList(q).first().map { it.id }.toSet()
        assertEquals(100, before.size)
        all = listOf("new") + all
        s.refreshList(q, force = true)
        val after = s.observeList(q).first().map { it.id }.toSet()
        assertEquals("missing after the refresh", emptySet<String>(), before - after)
        assertTrue("new" in after)
    }
}
