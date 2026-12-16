package com.woodarddigital.soundbucket.core.data

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SearchRepositoryTest : SyncTestBase() {
    private val gate by lazy { cache() }
    private val meRepo by lazy { RoomMeRepository(authApi, requestsApi, db.libraryDao(), db.syncStateDao(), gate) }
    private fun search() = NetworkSearchRepository(itemsApi, podcastsApi, musicApi, meRepo, sermonsApi)

    private fun lib(id: String, kind: String) = """{"id":"$id","name":"L","kind":"$kind","role":"listener","canDownload":false}"""

    private fun signIn(vararg kinds: String, user: String = "u1") = runBlocking {
        routes["/api/me"] = {
            json("""{"id":"$user","username":"x","libraries":[${kinds.joinToString(",") { lib("l-$it", it) }}]}""")
        }
        routes["/api/requests/config"] = { error(404, "not_found") }
        meRepo.refresh(force = true)
    }

    private val book = """{"id":"b1","libraryId":"lb","title":"Dune"}"""
    private val booksOk = """{"items":[$book],"total":1}"""
    private val musicOk = """{"albums":[{"id":"al1","libraryId":"lm","title":"A","albumArtist":{"id":"ar","name":"Art"}}],"artists":[],"tracks":[],"playlists":[]}"""
    private val podcastsOk = """{"podcasts":[{"id":"p1","libraryId":"lp","title":"Show"}],"episodes":[]}"""

    @Test
    fun searchesEverySectionTheUserHasALibraryFor() = runBlocking {
        signIn("book", "music", "podcast")
        routes["/api/items"] = { json(booksOk) }
        routes["/api/music/search"] = { json(musicOk) }
        routes["/api/podcasts/search"] = { json(podcastsOk) }
        val r = search().search("  Dune ")
        assertEquals("Dune", r.term)
        assertEquals("b1", (r.books as SearchSection.Found).value.items.single().id)
        assertEquals("al1", (r.music as SearchSection.Found).value.albums.single().id)
        assertEquals("p1", (r.podcasts as SearchSection.Found).value.podcasts.single().id)
        assertEquals("Dune", requestsTo("/api/items").single().requestUrl!!.queryParameter("q"))
        assertEquals("50", requestsTo("/api/items").single().requestUrl!!.queryParameter("limit"))
        assertEquals("6", requestsTo("/api/music/search").single().requestUrl!!.queryParameter("limit"))
    }

    @Test
    fun musicAndPodcastSectionsAreSkippedWithoutALibraryOrWhenPodcastsAreDisabled() = runBlocking {
        signIn("book")
        routes["/api/items"] = { json(booksOk) }
        val s = search()
        val r = s.search("dune")
        assertEquals(SearchSection.Unavailable, r.music)
        assertEquals(SearchSection.Unavailable, r.podcasts)
        assertEquals(0, requestsTo("/api/music/search").size + requestsTo("/api/podcasts/search").size)

        signIn("book", "podcast")
        meRepo.setPodcastsDisabled(true)
        assertEquals(SearchSection.Unavailable, s.search("dune2").podcasts)
    }

    @Test
    fun termCacheServesAnInstantCopyKeyedByUserAndLowercaseTerm() = runBlocking {
        signIn("book")
        routes["/api/items"] = { json(booksOk) }
        val s = search()
        assertNull(s.cached("Dune"))
        s.search("Dune")
        assertNotNull(s.cached("  dune "))
        assertEquals("b1", ((s.cached("DUNE"))!!.books as SearchSection.Found).value.items.single().id)
        signIn("book", user = "someone-else")
        assertNull(s.cached("dune")) // another account does not see it
    }

    @Test
    fun cacheKeepsTwentyTermsAndEvictsTheOldest() = runBlocking {
        signIn("book")
        routes["/api/items"] = { json(booksOk) }
        val s = search()
        for (i in 1..21) s.search("term $i")
        assertNull(s.cached("term 1"))
        assertNotNull(s.cached("term 2"))
        assertNotNull(s.cached("term 21"))
        // Searching an old term again moves it to the newest slot.
        s.search("term 2")
        s.search("term 22")
        assertNotNull(s.cached("term 2"))
        assertNull(s.cached("term 3"))
    }

    @Test
    fun termCacheUnit() {
        val c = TermCache<Int>(2)
        c.set("a", 1); c.set("b", 2); c.set("a", 3); c.set("c", 4)
        assertNull(c.get("b"))
        assertEquals(3, c.get("a"))
        assertEquals(2, c.size())
    }

    @Test
    fun aFailingSectionDoesNotSpoilTheOthers() = runBlocking {
        signIn("book", "music")
        routes["/api/items"] = { json(booksOk) }
        routes["/api/music/search"] = { error(500, "internal_error") }
        val r = search().search("dune")
        assertTrue(r.books is SearchSection.Found)
        assertEquals(SearchSection.Failed("internal_error", "internal_error"), r.music)
    }

    @Test
    fun badRequestMeansNoResultsNotAnError() = runBlocking {
        signIn("book", "music")
        routes["/api/items"] = { error(400, "invalid_request") }
        routes["/api/music/search"] = { error(400, "invalid_request") }
        val r = search().search("!!")
        assertTrue((r.books as SearchSection.Found).value.items.isEmpty())
        assertTrue((r.music as SearchSection.Found).value.albums.isEmpty())
    }

    @Test
    fun failedSectionFallsBackToItsCachedResultAsStale() = runBlocking {
        signIn("book", "music")
        routes["/api/items"] = { json(booksOk) }
        routes["/api/music/search"] = { json(musicOk) }
        val s = search()
        s.search("dune")
        routes["/api/music/search"] = { error(500, "internal_error") }
        server.shutdown()
        val r = s.search("dune")
        assertTrue((r.books as SearchSection.Found).stale)
        assertTrue((r.music as SearchSection.Found).stale)
    }

    @Test
    fun offlineSectionsAreReportedAsOffline() = runBlocking {
        signIn("book", "music")
        server.shutdown()
        val r = search().search("dune")
        assertEquals(SearchSection.Offline, r.books)
        assertEquals(SearchSection.Offline, r.music)
    }

    @Test
    fun blankTermMakesNoRequest() = runBlocking {
        signIn("book")
        val before = requests.size
        val r = search().search("   ")
        assertTrue((r.books as SearchSection.Found).value.items.isEmpty())
        assertEquals(before, requests.size)
    }
}
