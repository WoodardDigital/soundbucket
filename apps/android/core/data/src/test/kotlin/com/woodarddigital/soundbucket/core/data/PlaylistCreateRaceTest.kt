package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.SmartRule
import com.woodarddigital.soundbucket.core.model.SmartRules
import com.woodarddigital.soundbucket.core.model.SmartSort
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The edges of a playlist made offline: edits made while its create is on the wire, screens and writes that still hold
 * the `local-` id after the remap, a create whose answer was lost, and liked-id refreshes racing a sent like.
 */
class PlaylistCreateRaceTest : SyncTestBase() {
    private val gate by lazy { cache() }
    private val events = WriteEvents()
    private fun pending() = PendingWrites(db.outboxDao())
    private fun me() = RoomMeRepository(authApi, requestsApi, db.libraryDao(), db.syncStateDao(), gate)

    private fun music() = RoomMusicRepository(
        musicApi, progressApi, db.albumDao(), db.artistDao(), db.trackDao(), db.genreDao(), db.playlistDao(),
        db.likesDao(), db.homeRowDao(), db.syncStateDao(), gate, time, db.downloadDao(), pending(), lock,
    )

    private fun podcasts() = RoomPodcastsRepository(
        podcastsApi, db.podcastDao(), db.progressDao(), db.syncStateDao(), me(), gate, time, db.downloadDao(),
    )

    private val w by lazy {
        RoomLibraryWriter(
            db.outboxDao(), db.likesDao(), db.playlistDao(), db.trackDao(), db.albumDao(), db.podcastDao(), db.syncStateDao(),
            time, trigger, lock, events,
        )
    }

    private fun flusher() = RoomOpFlusher(
        db.outboxDao(), musicApi, podcastsApi, progressApi, authApi, db.playlistDao(), db.likesDao(), db.podcastDao(),
        music(), podcasts(), me(), pending(), events, time, lock, logger, itemsApi, books(),
    )

    private fun books() = RoomBooksRepository(
        itemsApi, db.bookDao(), db.bookmarkDao(), db.progressDao(), db.homeRowDao(), db.albumDao(), db.podcastDao(),
        db.outboxDao(), cache(), time, db.syncStateDao(),
    )

    private fun playlistJson(id: String, name: String, createdAt: Long = time.now, kind: String = "manual") =
        """{"id":"$id","name":"$name","trackCount":0,"durationMs":0,"updatedAt":5,"createdAt":$createdAt,"kind":"$kind","tracks":[]}"""

    private fun rules(limit: Int = 100) =
        SmartRules("all", listOf(SmartRule("genre", "is", JsonPrimitive("Jazz"))), SmartSort("random", "asc"), limit)

    private fun writes() = requests.filter { it.method != "GET" }.map { "${it.method} ${it.requestUrl!!.encodedPath}" }

    private fun isCreate(r: RecordedRequest) = r.method == "POST" && r.requestUrl!!.encodedPath == "/api/playlists"

    // ---- edits while the create is on the wire (finding 2) ----

    @Test
    fun aRenameMadeWhileTheCreateIsOnTheWireIsSentAfterItInsteadOfBeingLost() = runBlocking {
        lateinit var local: String
        handler = { r ->
            when {
                isCreate(r) -> {
                    // The person renames while POST /api/playlists is being answered.
                    runBlocking { assertTrue(w.renamePlaylist(local, "Second") is WriteResult.Ok) }
                    json(playlistJson("p-real", "First"), 201)
                }
                r.method == "PATCH" -> json(playlistJson("p-real", "Second"))
                r.method == "GET" && r.path == "/api/playlists/p-real" -> json(playlistJson("p-real", "Second"))
                else -> json("""{"playlists":[${playlistJson("p-real", "Second")}]}""")
            }
        }
        local = (w.createPlaylist("First") as WriteResult.Ok).id!!
        assertTrue(flusher().flush() is OpFlushResult.Sent)
        assertEquals(listOf("POST /api/playlists", "PATCH /api/playlists/p-real"), writes())
        assertEquals("""{"name":"Second"}""", requests.first { it.method == "PATCH" }.body.readUtf8())
        assertEquals("Second", db.playlistDao().getById("p-real")!!.name)
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun aSmartRulesEditMadeWhileTheCreateIsOnTheWireIsSentAfterIt() = runBlocking {
        lateinit var local: String
        val rules = rules(limit = 25)
        handler = { r ->
            when {
                isCreate(r) -> {
                    runBlocking { w.updateSmartPlaylist(local, "Smart 2", rules) }
                    json(playlistJson("p-real", "Smart", kind = "smart"), 201)
                }
                r.method == "PATCH" -> json(playlistJson("p-real", "Smart 2", kind = "smart"))
                r.method == "GET" && r.path == "/api/playlists/p-real" -> json(playlistJson("p-real", "Smart 2", kind = "smart"))
                else -> json("""{"playlists":[]}""")
            }
        }
        local = (w.createSmartPlaylist("Smart", rules()) as WriteResult.Ok).id!!
        flusher().flush()
        assertEquals(listOf("POST /api/playlists", "PATCH /api/playlists/p-real"), writes())
        val patch = requests.first { it.method == "PATCH" }.body.readUtf8()
        assertTrue(patch, patch.contains("\"name\":\"Smart 2\"") && patch.contains("\"limit\":25"))
    }

    @Test
    fun deletingAPlaylistWhileItsCreateIsOnTheWireDeletesItOnTheServer() = runBlocking {
        lateinit var local: String
        handler = { r ->
            when {
                isCreate(r) -> {
                    runBlocking { w.deletePlaylist(local) }
                    json(playlistJson("p-real", "Gone soon"), 201)
                }
                r.method == "DELETE" -> MockResponse().setResponseCode(204)
                else -> json("""{"playlists":[]}""")
            }
        }
        local = (w.createPlaylist("Gone soon", listOf("t1")) as WriteResult.Ok).id!!
        flusher().flush()
        // No orphan: the playlist the create made is deleted with its real id.
        assertEquals(listOf("POST /api/playlists", "DELETE /api/playlists/p-real"), writes())
        assertNull(db.playlistDao().getById(local))
        assertNull(db.playlistDao().getById("p-real"))
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun aCreateThatFailedOnceIsNotEditedOrDroppedAfterwards() = runBlocking {
        handler = { r -> if (isCreate(r)) error(503, "unavailable") else json("""{"playlists":[]}""") }
        val local = (w.createPlaylist("Maybe") as WriteResult.Ok).id!!
        assertTrue(flusher().flush() is OpFlushResult.Failed)
        // The server may have committed it: the rename travels as its own op and a delete keeps the create.
        w.renamePlaylist(local, "Maybe 2")
        val ops = pending().ops().map { it.second }
        assertEquals(WriteOp.PlaylistCreate(local, "Maybe"), ops[0])
        assertEquals(WriteOp.PlaylistRename(local, "Maybe 2"), ops[1])
        w.deletePlaylist(local)
        assertEquals(listOf(WriteOp.PlaylistCreate(local, "Maybe"), WriteOp.PlaylistDelete(local)), pending().ops().map { it.second })
    }

    // ---- the local id after the remap (finding 3) ----

    @Test
    fun aScreenOpenedOnTheLocalIdFollowsTheRemapAndItsWritesReachTheRealPlaylist() = runBlocking {
        handler = { r ->
            when {
                isCreate(r) -> json(playlistJson("p-real", "Mix"), 201)
                r.method == "GET" && r.path == "/api/playlists/p-real" -> json(playlistJson("p-real", "Mix"))
                r.method == "GET" -> json("""{"playlists":[${playlistJson("p-real", "Mix")}]}""")
                else -> MockResponse().setResponseCode(204)
            }
        }
        val local = (w.createPlaylist("Mix", listOf("t1")) as WriteResult.Ok).id!!
        val repo = music()
        assertEquals(local, repo.observePlaylist(local).first()!!.id)
        flusher().flush()

        // The route still says local-...: the screen shows the real playlist, not an error.
        val shown = repo.observePlaylist(local).first()
        assertNotNull(shown)
        assertEquals("p-real", shown!!.id)
        assertEquals("p-real", db.playlistDao().aliasFor(local))

        // Writes made with the stale id go to the real one (no orphan slots under local-..., no 404 refusal).
        requests.clear()
        assertEquals(WriteResult.Ok("p-real"), w.addToPlaylist(local, listOf("t2")))
        assertEquals(WriteResult.Ok("p-real"), w.removeFromPlaylist(local, "t1"))
        assertEquals(WriteResult.Ok("p-real"), w.reorderPlaylist(local, listOf("t2")))
        assertEquals(WriteResult.Ok("p-real"), w.renamePlaylist(local, "Mix 2"))
        assertEquals(listOf("t2"), db.playlistDao().getTrackIds("p-real"))
        assertTrue(db.playlistDao().getTrackIds(local).isEmpty())
        assertTrue(pending().ops().all { it.second.playlistId() == "p-real" })
        assertEquals(RefreshResult.Ok(refreshed = false), repo.refreshPlaylist(local, force = true))

        w.deletePlaylist(local)
        assertEquals(listOf(WriteOp.PlaylistDelete("p-real")), pending().ops().map { it.second })
        flusher().flush()
        assertEquals(listOf("DELETE /api/playlists/p-real"), writes())
    }

    // ---- a create whose answer was lost (finding 4) ----

    @Test
    fun nameTakenOnARetriedCreateAdoptsThePlaylistTheFirstAttemptMade() = runBlocking {
        var committed = false
        handler = { r ->
            when {
                isCreate(r) && !committed -> {
                    committed = true
                    error(503, "unavailable") // the server made it, the answer never arrived
                }
                isCreate(r) -> error(409, "name_taken")
                r.method == "GET" && r.path == "/api/playlists/p-real" -> json(playlistJson("p-real", "Run", createdAt = time.now))
                r.method == "GET" && r.path == "/api/playlists/p-old" -> json(playlistJson("p-old", "Other", createdAt = 1))
                r.method == "GET" -> json(
                    """{"playlists":[${playlistJson("p-old", "Other")},${playlistJson("p-real", "Run")}]}""",
                )
                else -> json("""{"added":1,"skipped":0}""")
            }
        }
        val local = (w.createPlaylist("Run") as WriteResult.Ok).id!!
        w.addToPlaylist(local, listOf("t1"))
        assertTrue(flusher().flush() is OpFlushResult.Failed)
        time.advance(10 * 60_000)
        val msgs = mutableListOf<String>()
        val listener = launch(start = CoroutineStart.UNDISPATCHED) { events.failures.collect { msgs += it } }
        assertTrue(flusher().flush() is OpFlushResult.Sent)
        yield()
        listener.cancel()
        assertTrue(writes().contains("POST /api/playlists/p-real/tracks"))
        assertNull(db.playlistDao().getById(local))
        assertNotNull(db.playlistDao().getById("p-real"))
        assertEquals("p-real", db.playlistDao().aliasFor(local))
        assertEquals(0, db.outboxDao().count())
        assertTrue(msgs.isEmpty())
    }

    @Test
    fun nameTakenByAnOlderPlaylistIsStillRefused() = runBlocking {
        handler = { r ->
            when {
                isCreate(r) -> error(409, "name_taken")
                r.method == "GET" && r.path == "/api/playlists/p-old" -> json(playlistJson("p-old", "Run", createdAt = 5))
                else -> json("""{"playlists":[${playlistJson("p-old", "Run", createdAt = 5)}]}""")
            }
        }
        val local = (w.createPlaylist("Run") as WriteResult.Ok).id!!
        w.addToPlaylist(local, listOf("t1"))
        val msg = async(start = CoroutineStart.UNDISPATCHED) { events.failures.first() }
        flusher().flush()
        assertEquals(NAME_TAKEN_TEXT, msg.await())
        assertNull(db.playlistDao().getById(local))
        assertNull(db.playlistDao().aliasFor(local))
        assertEquals(0, db.outboxDao().count())
        assertFalse(writes().any { it.contains("p-old") })
    }

    // ---- liked ids refreshed while a like is delivered (finding 10) ----

    @Test
    fun aLikeDeliveredWhileTheSyncReadsTheLikedIdsDoesNotFlipBack() = runBlocking {
        routes["/api/progress"] = { json("""{"progress":[]}""") }
        routes["/api/tracks/t1/like"] = { json("""{"liked":true}""") }
        routes["/api/likes/ids"] = {
            // The server answers from before the like; the like is delivered (and leaves the outbox) meanwhile.
            runBlocking { flusher().flush() }
            json("""{"ids":["a"],"updatedAt":3}""")
        }
        w.setLiked(listOf("t1"), true)
        engine().pull()
        assertEquals(0, db.outboxDao().count())
        assertTrue("t1" in db.likesDao().getIds())
    }

    @Test
    fun aLikeDeliveredWhileTheLikedPageRefreshesDoesNotFlipBack() = runBlocking {
        routes["/api/tracks/t1/like"] = { json("""{"liked":true}""") }
        routes["/api/likes"] = { json("""{"tracks":[],"total":0,"unavailableCount":0,"durationMs":0}""") }
        routes["/api/likes/ids"] = {
            runBlocking { flusher().flush() }
            json("""{"ids":["a"]}""")
        }
        w.setLiked(listOf("t1"), true)
        music().refreshLiked(force = true)
        assertTrue("t1" in db.likesDao().getIds())
    }
}
