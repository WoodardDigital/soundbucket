package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.entity.BookEntity
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MeRepositoryTest : SyncTestBase() {
    private val gate by lazy { cache() }
    private fun repo() = RoomMeRepository(authApi, requestsApi, db.libraryDao(), db.syncStateDao(), gate)

    private fun lib(id: String, kind: String, extra: String = "") =
        """{"id":"$id","name":"Lib $id","kind":"$kind","role":"listener","canDownload":true$extra}"""

    private fun me(libs: List<String>, prefs: String = "{}", extra: String = "") =
        """{"id":"u1","username":"lev","displayName":"Lev","libraries":[${libs.joinToString(",")}],"preferences":$prefs$extra}"""

    private val requestsOn = """{"enabled":true,"canRequest":true,"mode":"auto","maxOpen":5}"""

    @Test
    fun snapshotIsEmptyBeforeTheFirstLoad() = runBlocking {
        val s = repo().current()
        assertFalse(s.loaded)
        assertFalse(s.podcastsAvailable)
        assertFalse(s.requestsAvailable)
    }

    @Test
    fun meIsCachedWithTheTtlAndWorksOffline() = runBlocking {
        routes["/api/me"] = { json(me(listOf(lib("lb", "book"), lib("lm", "music")), """{"homeFilter":"music"}""")) }
        routes["/api/requests/config"] = { json(requestsOn) }
        val r = repo()
        assertEquals(RefreshResult.Ok(true), r.refresh())
        assertEquals(RefreshResult.Ok(false), r.refresh())
        assertEquals(1, requestsTo("/api/me").size)
        server.shutdown()
        assertEquals(RefreshResult.Offline, r.refresh(force = true))
        val s = r.current()
        assertEquals("lev", s.user!!.username)
        assertEquals(listOf("lb"), s.bookLibraries.map { it.id })
        assertEquals("music", s.preferences.homeFilter)
        assertTrue(s.requestsAvailable) // a failed refresh keeps what was known
    }

    @Test
    fun podcastsAvailableNeedsAPodcastLibraryAndTheFeatureOn() = runBlocking {
        routes["/api/me"] = { json(me(listOf(lib("lb", "book")))) }
        val r = repo()
        r.refresh()
        assertFalse(r.current().podcastsAvailable)
        routes["/api/me"] = { json(me(listOf(lib("lb", "book"), lib("lp", "podcast")))) }
        r.refresh(force = true)
        assertTrue(r.current().podcastsAvailable)
        r.setPodcastsDisabled(true)
        assertFalse(r.current().podcastsAvailable)
        r.setPodcastsDisabled(false)
        assertTrue(r.current().podcastsAvailable)
    }

    @Test
    fun requestsAvailableNeedsEnabledAndCanRequest() = runBlocking {
        routes["/api/me"] = { json(me(listOf(lib("lm", "music")))) }
        val r = repo()
        routes["/api/requests/config"] = { json(requestsOn) }
        r.refresh(force = true)
        assertTrue(r.current().requestsAvailable)
        routes["/api/requests/config"] = { json("""{"enabled":true,"canRequest":false}""") }
        r.refresh(force = true)
        assertFalse(r.current().requestsAvailable)
        routes["/api/requests/config"] = { json("""{"enabled":false,"canRequest":true}""") }
        r.refresh(force = true)
        assertFalse(r.current().requestsAvailable)
    }

    @Test
    fun requestsRoute404AndServerErrorsMeanOff() = runBlocking {
        routes["/api/me"] = { json(me(listOf(lib("lm", "music")))) }
        val r = repo()
        routes["/api/requests/config"] = { json(requestsOn) }
        r.refresh(force = true)
        routes["/api/requests/config"] = { error(404, "not_found") }
        assertTrue(r.refresh(force = true).isSuccess) // /api/me itself is fine
        assertFalse(r.current().requestsAvailable)
        routes["/api/requests/config"] = { json(requestsOn) }
        r.refresh(force = true)
        routes["/api/requests/config"] = { error(500, "internal_error") }
        r.refresh(force = true)
        assertFalse(r.current().requestsAvailable)
    }

    @Test
    fun requestsAreNotAskedWithoutAMusicLibrary() = runBlocking {
        routes["/api/me"] = { json(me(listOf(lib("lb", "book")))) }
        routes["/api/requests/config"] = { json(requestsOn) }
        repo().refresh()
        assertEquals(0, requestsTo("/api/requests/config").size)
        assertFalse(repo().current().requestsAvailable)
    }

    @Test
    fun uploadsAndDriveAvailabilityComeFromTheMeFields() = runBlocking {
        val uploads = ""","uploads":{"available":true,"canCreateLibraries":false,"chunkBytes":1,"maxFileBytes":2,"maxFiles":3}"""
        val drive = ""","drive":{"enabled":true,"canConnect":true,"connections":0}"""
        routes["/api/me"] = { json(me(listOf(lib("lb", "book", ""","canUpload":true""")), extra = uploads + drive)) }
        val r = repo()
        r.refresh()
        assertTrue(r.current().uploadsAvailable)
        assertTrue(r.current().driveAvailable)
        routes["/api/me"] = { json(me(listOf(lib("lb", "book")), extra = uploads + ""","drive":{"enabled":true,"canConnect":false,"connections":0}""")) }
        r.refresh(force = true)
        assertFalse(r.current().uploadsAvailable) // available server-side, but nothing here can take uploads
        assertFalse(r.current().driveAvailable)
        routes["/api/me"] = { json(me(listOf(lib("lb", "book")))) }
        r.refresh(force = true)
        assertFalse(r.current().uploadsAvailable)
        assertFalse(r.current().driveAvailable)
    }

    @Test
    fun defaultLibraryIgnoresGoneAndWrongKindIds() = runBlocking {
        val libs = listOf(lib("b1", "book"), lib("b2", "book"), lib("m1", "music"))
        routes["/api/me"] = { json(me(libs, """{"booksLibrary":"b2","musicLibrary":"b1"}""")) }
        val r = repo()
        r.refresh()
        val s = r.current()
        assertEquals("b2", s.defaultLibrary(LibraryKind.BOOK)!!.id)
        assertNull(s.defaultLibrary(LibraryKind.MUSIC)) // b1 is a book library: wrong kind
        assertNull(s.defaultLibrary(LibraryKind.PODCAST))
        routes["/api/me"] = { json(me(libs, """{"booksLibrary":"deleted"}""")) }
        r.refresh(force = true)
        assertNull(r.current().defaultLibrary(LibraryKind.BOOK)) // gone: all libraries
        routes["/api/me"] = { json(me(libs, """{"musicLibrary":"m1"}""")) }
        r.refresh(force = true)
        assertEquals("m1", r.current().defaultLibrary(LibraryKind.MUSIC)!!.id)
    }

    @Test
    fun hiddenLibrariesStayOutOfTheListeningListsButRemainReachable() = runBlocking {
        val hidden = ""","hiddenLibraries":[${lib("s", "sermon", ""","canUpload":true""")}]"""
        routes["/api/me"] = {
            json(me(listOf(lib("b", "book")), """{"hiddenLibraries":["s"]}""", extra = hidden))
        }
        val r = repo()
        r.refresh()
        val s = r.current()
        assertEquals(listOf("b"), s.libraries.map { it.id })
        assertTrue(s.sermonLibraries.isEmpty()) // the Sermons tab keys off this
        assertEquals(listOf("s"), s.hiddenLibraries.map { it.id })
        assertEquals(listOf("b", "s"), s.reachableLibraries.map { it.id }) // uploads, Drive and library settings
        assertEquals(listOf("s"), s.preferences.hiddenLibraries)
        // Un-hiding puts it back in the listening lists (and the Room table, which the tabs read).
        routes["/api/me"] = { json(me(listOf(lib("b", "book"), lib("s", "sermon")))) }
        r.refresh(force = true)
        assertEquals(listOf("s"), r.current().sermonLibraries.map { it.id })
        assertTrue(r.current().hiddenLibraries.isEmpty())
    }

    @Test
    fun sermonsLayoutSurvivesTheLibraryTable() = runBlocking {
        // The Sermons tab and the Books filter read the cached table, not the response: the layout must round-trip.
        routes["/api/me"] = {
            json(me(listOf(lib("b", "book", ""","bookLayout":"folders""""), lib("s", "sermon", ""","bookLayout":"folders""""))))
        }
        val r = repo()
        r.refresh()
        val s = r.current()
        assertEquals(listOf("s"), s.sermonLibraries.map { it.id })
        assertEquals(listOf("b"), s.bookLibraries.map { it.id })
    }

    @Test
    fun aServerThatStillSendsBookPlusSermonsLayoutIsSermonsToo() = runBlocking {
        routes["/api/me"] = {
            json(me(listOf(lib("b", "book", ""","bookLayout":"folders""""), lib("s", "book", ""","bookLayout":"sermons""""))))
        }
        val r = repo()
        r.refresh()
        val s = r.current()
        assertEquals(listOf("s"), s.sermonLibraries.map { it.id })
        assertEquals(listOf("b"), s.bookLibraries.map { it.id })
        // Cached as a sermon library, so the Books queries only need kind = 'sermon'.
        assertEquals("sermon", db.libraryDao().getAll().single { it.id == "s" }.kind)
    }

    @Test
    fun librariesLandInTheTableInServerOrderAndRemovedOnesDisappear() = runBlocking {
        routes["/api/me"] = { json(me(listOf(lib("z", "book"), lib("a", "book")))) }
        val r = repo()
        r.refresh()
        assertEquals(listOf("z", "a"), db.libraryDao().getAll().map { it.id })
        routes["/api/me"] = { json(me(listOf(lib("a", "book")))) }
        r.refresh(force = true)
        assertEquals(listOf("a"), r.snapshot.first().libraries.map { it.id })
    }

    @Test
    fun clearAllWipesEveryTableAndTheSearchCache() = runBlocking {
        routes["/api/me"] = { json(me(listOf(lib("lb", "book")))) }
        val me = repo()
        me.refresh()
        db.bookDao().upsertBook(
            BookEntity("b1", "lb", "T", null, "[]", "[]", "[]", "", 1, null, 1),
        )
        writer().enqueueProgress("b1", positionMs = 1, durationMs = 10, isFinished = false)
        db.syncStateDao().setLong("progressSince", 5)
        val search = NetworkSearchRepository(itemsApi, podcastsApi, musicApi, me, sermonsApi)
        routes["/api/items"] = { json("""{"items":[],"total":0}""") }
        search.search("dune")
        assertTrue(search.cached("dune") != null)

        LocalDataCleaner(db, engine(), search, emptySet(), MemoryIdentity()).clearAll()

        assertFalse(me.current().loaded)
        assertNull(db.bookDao().getById("b1"))
        assertEquals(0, db.outboxDao().count())
        assertNull(db.progressDao().get("book", "b1"))
        assertNull(db.syncStateDao().getLong("progressSince"))
        assertNull(search.cached("dune"))
    }
}
