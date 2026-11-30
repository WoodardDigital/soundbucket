package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.HomeKinds
import com.woodarddigital.soundbucket.core.model.HomeLayout
import com.woodarddigital.soundbucket.core.model.HomeRow
import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.core.network.ApiException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** The layout routes against a MockWebServer: the bodies the server's strict schema needs, and what Home caches. */
class HomeLayoutRepositoryTest : DataTestBase() {
    private val gate by lazy { cache() }

    private fun books() = RoomBooksRepository(
        itemsApi, db.bookDao(), db.bookmarkDao(), db.progressDao(), db.homeRowDao(), db.albumDao(), db.podcastDao(),
        db.outboxDao(), gate, time, db.syncStateDao(),
    )

    private fun repo(books: BooksRepository = books()) = NetworkHomeLayoutRepository(itemsApi, books)

    private val layoutJson = """{"layout":{"version":1,"rows":[{"id":"p1","kind":"pinned","pins":[{"type":"liked"}]}]},"isDefault":false,"updatedAt":7}"""
    private val homeJson = """{"continueListening":[],"recentlyAdded":[],"shortcuts":[],"newEpisodes":[]}"""

    private fun sent() = requests.map { "${it.method} ${it.requestUrl!!.encodedPath}" }

    @Test
    fun loadReadsTheLayoutOnceAndKeepsIt() = runBlocking {
        handler = { json(layoutJson) }
        val r = repo()
        assertNull(r.layout.value)
        assertEquals(7L, r.load().updatedAt)
        r.load()
        assertEquals(1, requests.size)
        r.load(force = true)
        assertEquals(2, requests.size)
        assertEquals("p1", r.layout.value!!.layout.rows.single().id)
    }

    @Test
    fun pinningPostsThePinWithoutARowIdAndRefreshesHome() = runBlocking {
        handler = { r -> if (r.requestUrl!!.encodedPath == "/api/home") json(homeJson) else json(layoutJson) }
        val r = repo()
        r.pin(Pin.album("a1"))
        val post = requests.first()
        assertEquals("POST", post.method)
        assertEquals("/api/home/pins", post.requestUrl!!.encodedPath)
        assertEquals("""{"pin":{"type":"album","id":"a1"}}""", post.body.readUtf8())
        assertTrue("Home is fetched again so the new row shows", sent().contains("GET /api/home"))
        assertTrue(r.layout.value!!.layout.isPinned(Pin.liked()))
    }

    @Test
    fun unpinningIsADeleteWithAJsonBody() = runBlocking {
        handler = { r -> if (r.requestUrl!!.encodedPath == "/api/home") json(homeJson) else json(layoutJson) }
        repo().unpin(Pin.view(com.woodarddigital.soundbucket.core.model.HomeView.REQUESTS), rowId = "p1")
        val del = requests.first()
        assertEquals("DELETE", del.method)
        assertEquals("/api/home/pins", del.requestUrl!!.encodedPath)
        assertEquals("""{"pin":{"type":"view","view":"requests"},"rowId":"p1"}""", del.body.readUtf8())
        assertEquals("application/json", del.getHeader("Content-Type")?.substringBefore(";"))
    }

    @Test
    fun savingPutsTheWholeLayoutAndOmitsWhatIsUnset() = runBlocking {
        handler = { r -> if (r.requestUrl!!.encodedPath == "/api/home") json(homeJson) else json(layoutJson) }
        val layout = HomeLayout(
            1,
            listOf(
                HomeRow("shortcuts", HomeKinds.SHORTCUTS),
                HomeRow("p1", HomeKinds.PINNED, title = "Mine", limit = 5, pins = listOf(Pin.liked())),
                HomeRow("rec", HomeKinds.RECENTLY_ADDED, hidden = true),
            ),
        )
        repo().save(layout)
        val put = requests.first()
        assertEquals("PUT", put.method)
        assertEquals("/api/home/layout", put.requestUrl!!.encodedPath)
        assertEquals(
            """{"layout":{"version":1,"rows":[{"id":"shortcuts","kind":"shortcuts"},""" +
                """{"id":"p1","kind":"pinned","title":"Mine","limit":5,"pins":[{"type":"liked"}]},""" +
                """{"id":"rec","kind":"recently_added","hidden":true}]}}""",
            put.body.readUtf8(),
        )
    }

    @Test
    fun resettingDeletesTheLayoutAndHoldsTheDefault() = runBlocking {
        handler = { r -> if (r.requestUrl!!.encodedPath == "/api/home") json(homeJson) else MockResponse().setResponseCode(204) }
        val r = repo()
        r.reset()
        assertEquals("DELETE /api/home/layout", sent().first())
        assertTrue(r.layout.value!!.isDefault)
        assertEquals(4, r.layout.value!!.layout.rows.size)
    }

    @Test
    fun aRefusedWriteThrowsTheServersCodeAndKeepsTheOldLayout() = runBlocking {
        var fail = false
        handler = { r ->
            when {
                r.requestUrl!!.encodedPath == "/api/home" -> json(homeJson)
                fail -> error(409, "row_full")
                else -> json(layoutJson)
            }
        }
        val r = repo()
        r.load()
        fail = true
        try {
            r.pin(Pin.book("b"))
            fail("expected row_full")
        } catch (e: ApiException) {
            assertEquals("row_full", e.code)
            assertEquals(409, e.status)
        }
        assertEquals(7L, r.layout.value!!.updatedAt)
    }

    @Test
    fun wipingForgetsTheLayout() = runBlocking {
        handler = { json(layoutJson) }
        val r = repo()
        r.load()
        r.wipe()
        assertNull(r.layout.value)
    }

    @Test
    fun isPinnedLooksAtPinnedRowsByKey() {
        val layout = HomeLayout(
            1,
            listOf(
                HomeRow("a", HomeKinds.PINNED, pins = listOf(Pin.book("b1"))),
                HomeRow("b", HomeKinds.PINNED, pins = listOf(Pin.liked())),
            ),
        )
        assertTrue(layout.isPinned(Pin.book("b1")))
        assertFalse(layout.isPinned(Pin.book("b2")))
        assertTrue(layout.isPinned(Pin.liked(), rowId = "b"))
        assertFalse(layout.isPinned(Pin.liked(), rowId = "a"))
    }

    // --- what Home caches -----------------------------------------------------------------------------------------

    @Test
    fun homeWithRowsIsCachedWithTheRowsAndComesBackOffline() = runBlocking {
        handler = {
            json(
                """{"continueListening":[],"recentlyAdded":[],"shortcuts":[],"newEpisodes":[],"rows":[
                    {"id":"p","kind":"pinned","title":"Mine","items":[{"type":"album","id":"a1","title":"Nocturnes","coverId":"a1","coverHash":"h"}]}]}""",
            )
        }
        val books = books()
        books.refreshHome()
        val cached = books.observeHome().first()!!
        assertEquals("Mine", cached.rows!!.single().title)
        assertEquals("Nocturnes", cached.rows!!.single().items.single().title)
    }

    @Test
    fun homeWithoutRowsLeavesRowsNullSoHomeStaysAsItWas() = runBlocking {
        handler = { json(homeJson) }
        val books = books()
        books.refreshHome()
        assertNull(books.observeHome().first()!!.rows)
        assertNotNull(books.observeHome().first())
    }

    @Test
    fun aFinishedOrHiddenEpisodeLeavesACustomizedRowToo() = runBlocking {
        val ep = """{"type":"episode","id":"e1","podcastId":"p","podcastTitle":"S","libraryId":"l","title":"Ep","pubDate":5}"""
        handler = {
            json(
                """{"continueListening":[],"recentlyAdded":[],"shortcuts":[],"newEpisodes":[],"rows":[
                    {"id":"n","kind":"new_episodes","title":"New episodes","items":[$ep]}]}""",
            )
        }
        val books = books()
        books.refreshHome()
        assertEquals(1, books.observeHome().first()!!.rows!!.single().items.size)
        db.syncStateDao().set(HomeHidden.KEY, HomeHidden.encode(setOf("e1")))
        assertEquals(0, books.observeHome().first()!!.rows!!.single().items.size)
    }
}
