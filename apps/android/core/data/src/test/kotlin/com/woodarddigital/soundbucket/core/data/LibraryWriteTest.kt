package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.entity.OutboxEntity
import com.woodarddigital.soundbucket.core.database.entity.PlaylistEntity
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The write side of likes, playlists, follows and pins: Room changes first (so the screen is right offline), the outbox
 * replays the writes in order, and a refusal puts things back and says why.
 */
class LibraryWriteTest : SyncTestBase() {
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

    private fun libraryWriter() = RoomLibraryWriter(
        db.outboxDao(), db.likesDao(), db.playlistDao(), db.trackDao(), db.albumDao(), db.podcastDao(), db.syncStateDao(),
        time, trigger, lock, events,
    )

    private fun flusher() = RoomOpFlusher(
        db.outboxDao(), musicApi, podcastsApi, progressApi, authApi, db.playlistDao(), db.likesDao(), db.podcastDao(),
        music(), podcasts(), me(), pending(), events, time, lock, logger, itemsApi, books(),
    )

    private fun books() = RoomBooksRepository(
        itemsApi, db.bookDao(), db.bookmarkDao(), db.progressDao(), db.homeRowDao(), db.albumDao(), db.podcastDao(),
        db.outboxDao(), cache(), time, db.syncStateDao(),
    )

    private fun playlistJson(id: String, name: String, tracks: Int = 0) =
        """{"id":"$id","name":"$name","trackCount":$tracks,"durationMs":0,"updatedAt":5,"tracks":[]}"""

    private fun seedPlaylist(id: String, name: String) = runBlocking {
        db.playlistDao().upsertPlaylist(PlaylistEntity(id, name, 0, 0, 1, "manual"))
    }

    private fun sent() = requests.map { "${it.method} ${it.requestUrl!!.encodedPath}" }

    // ---- likes ----

    @Test
    fun aLikeChangesRoomAtOnceAndWaitsInTheOutbox() = runBlocking {
        val w = libraryWriter()
        w.setLiked(listOf("t1"), true)
        assertEquals(listOf("t1"), db.likesDao().getIds())
        assertEquals(1, db.outboxDao().count())
        assertTrue(requests.isEmpty())
        assertEquals(1, trigger.requests)
    }

    @Test
    fun likeThenUnlikeSendsOnlyTheLastWish() = runBlocking {
        val w = libraryWriter()
        w.setLiked(listOf("t1"), true)
        w.setLiked(listOf("t1"), false)
        assertTrue(db.likesDao().getIds().isEmpty())
        assertEquals(listOf(WriteOp.Like("t1", false)), pending().ops().map { it.second })
    }

    @Test
    fun likesFlushToPutAndDeleteAndManyIsOneBulkCall() = runBlocking {
        handler = { r ->
            when {
                r.path == "/api/likes" -> json("""{"changed":2,"skipped":0}""")
                else -> json("""{"liked":${r.method == "PUT"}}""")
            }
        }
        val w = libraryWriter()
        w.setLiked(listOf("t1"), true)
        w.setLiked(listOf("t2"), false)
        w.setLiked(listOf("a", "b"), true)
        assertTrue(flusher().flush() is OpFlushResult.Sent)
        assertEquals(listOf("PUT /api/tracks/t1/like", "DELETE /api/tracks/t2/like", "POST /api/likes"), sent())
        assertEquals("""{"trackIds":["a","b"],"liked":true}""", requests[2].body.readUtf8())
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun anUnsentLikeSurvivesTheServersIdListOnSync() = runBlocking {
        routes["/api/progress"] = { json("""{"progress":[]}""") }
        routes["/api/likes/ids"] = { json("""{"ids":["a","b"],"updatedAt":3}""") }
        db.likesDao().like("t9")
        libraryWriter().setLiked(listOf("t9"), true)
        libraryWriter().setLiked(listOf("b"), false)
        engine().pull()
        // Server says a, b. Unsent: like t9 (goes first), unlike b (goes).
        assertEquals(listOf("t9", "a"), db.likesDao().getIds())
    }

    @Test
    fun aRefusedLikeIsUndoneFromTheServerAndExplained() = runBlocking {
        routes["/api/likes/ids"] = { json("""{"ids":[]}""") }
        handler = { r -> if (r.path == "/api/likes/ids") json("""{"ids":[]}""") else error(409, "likes_full") }
        libraryWriter().setLiked(listOf("t1"), true)
        val msg = async(start = CoroutineStart.UNDISPATCHED) { events.failures.first() }
        flusher().flush()
        assertEquals("Your Liked Songs list is full.", msg.await())
        assertTrue(db.likesDao().getIds().isEmpty())
        assertEquals(0, db.outboxDao().count())
    }

    // ---- playlists ----

    @Test
    fun aPlaylistMadeOfflineIsCreatedFirstThenItsEditsFollowWithTheRealId() = runBlocking {
        handler = { r ->
            when {
                r.method == "POST" && r.path == "/api/playlists" -> json(playlistJson("p-real", "Road Trip 2", 2), 201)
                r.method == "GET" && r.path == "/api/playlists/p-real" -> json(playlistJson("p-real", "Road Trip 2", 3))
                r.method == "GET" && r.path == "/api/playlists" -> json("""{"playlists":[${playlistJson("p-real", "Road Trip 2", 3)}]}""")
                r.method == "PUT" -> json(playlistJson("p-real", "Road Trip 2", 3))
                r.method == "POST" -> json("""{"added":1,"skipped":0}""")
                else -> MockResponse().setResponseCode(204)
            }
        }
        val w = libraryWriter()
        val created = w.createPlaylist("Road Trip", listOf("t1", "t2")) as WriteResult.Ok
        val local = created.id!!
        assertTrue(isLocalPlaylistId(local))
        // Rename and adds on a playlist that has no server id yet.
        w.renamePlaylist(local, "Road Trip 2")
        w.addToPlaylist(local, listOf("t3"))
        w.removeFromPlaylist(local, "t1")
        w.reorderPlaylist(local, listOf("t3", "t2"))
        assertEquals(listOf("t3", "t2"), db.playlistDao().getTrackIds(local))

        assertTrue(flusher().flush() is OpFlushResult.Sent)
        val writes = sent().filter { !it.startsWith("GET") }
        assertEquals(
            listOf(
                "POST /api/playlists",
                "POST /api/playlists/p-real/tracks",
                "DELETE /api/playlists/p-real/tracks/t1",
                "PUT /api/playlists/p-real/order",
            ),
            writes,
        )
        // The rename was folded into the create, so the server never sees a name it would have had to take twice.
        assertEquals("""{"name":"Road Trip 2","trackIds":["t1","t2"]}""", requests.first { it.method == "POST" && it.path == "/api/playlists" }.body.readUtf8())
        assertNull(db.playlistDao().getById(local))
        assertNotNull(db.playlistDao().getById("p-real"))
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun aPlaylistThatNeverReachedTheServerNeedsNoDelete() = runBlocking {
        val w = libraryWriter()
        val id = (w.createPlaylist("Temp", listOf("t1")) as WriteResult.Ok).id!!
        w.addToPlaylist(id, listOf("t2"))
        w.deletePlaylist(id)
        assertEquals(0, db.outboxDao().count())
        assertNull(db.playlistDao().getById(id))
    }

    @Test
    fun aDuplicateNameIsRefusedBeforeAnythingIsQueued() = runBlocking {
        seedPlaylist("p1", "Gym")
        val w = libraryWriter()
        val r = w.createPlaylist("  gym ")
        assertEquals(WriteResult.Rejected(NAME_TAKEN_TEXT), r)
        assertEquals(WriteResult.Rejected(NAME_EMPTY_TEXT), w.createPlaylist("   "))
        assertEquals(0, db.outboxDao().count())
        // Renaming a playlist to its own name is fine.
        assertTrue(w.renamePlaylist("p1", "Gym") is WriteResult.Ok)
    }

    @Test
    fun aRefusedRenameIsPutBackFromTheServerWithTheReason() = runBlocking {
        seedPlaylist("p1", "Old")
        handler = { r ->
            when {
                r.method == "PATCH" -> error(409, "name_taken")
                r.path == "/api/playlists/p1" -> json(playlistJson("p1", "Old"))
                else -> json("""{"playlists":[${playlistJson("p1", "Old")}]}""")
            }
        }
        libraryWriter().renamePlaylist("p1", "New")
        assertEquals("New", db.playlistDao().getById("p1")!!.name)
        val msg = async(start = CoroutineStart.UNDISPATCHED) { events.failures.first() }
        flusher().flush()
        assertEquals(NAME_TAKEN_TEXT, msg.await())
        assertEquals("Old", db.playlistDao().getById("p1")!!.name)
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun aRefusalDropsTheEditsThatWereMadeOnTopOfIt() = runBlocking {
        seedPlaylist("p1", "Mix")
        handler = { r -> if (r.method == "PUT") error(409, "order_mismatch") else json(playlistJson("p1", "Mix")) }
        val w = libraryWriter()
        w.reorderPlaylist("p1", listOf("t2", "t1"))
        w.removeFromPlaylist("p1", "t1")
        val msg = async(start = CoroutineStart.UNDISPATCHED) { events.failures.first() }
        flusher().flush()
        assertEquals("The playlist changed. Reloaded.", msg.await())
        assertEquals(0, db.outboxDao().count())
        assertFalse(sent().any { it.startsWith("DELETE") })
    }

    @Test
    fun aNetworkFailureKeepsEverythingInOrderAndNothingOvertakes() = runBlocking {
        seedPlaylist("p1", "Mix")
        var fail = true
        handler = { r ->
            when {
                fail && r.method == "POST" -> error(503, "unavailable")
                r.method == "POST" -> json("""{"added":1,"skipped":0}""")
                r.path == "/api/playlists/p1" -> json(playlistJson("p1", "Mix", 1))
                else -> MockResponse().setResponseCode(204)
            }
        }
        val w = libraryWriter()
        w.addToPlaylist("p1", listOf("t1"))
        w.removeFromPlaylist("p1", "t0")
        val first = flusher().flush()
        assertTrue(first is OpFlushResult.Failed)
        assertEquals(listOf("POST /api/playlists/p1/tracks"), sent())
        assertEquals(2, db.outboxDao().count())
        // Still inside the retry delay: nothing is sent, nothing is skipped.
        assertTrue(flusher().flush() is OpFlushResult.Backoff)
        assertEquals(1, requests.size)
        // Later it goes through, the add first and the remove after it.
        fail = false
        time.advance(10 * 60_000)
        requests.clear()
        assertTrue(flusher().flush() is OpFlushResult.Sent)
        assertEquals(listOf("POST /api/playlists/p1/tracks", "DELETE /api/playlists/p1/tracks/t0"), sent().take(2))
    }

    @Test
    fun playlistListsAreNotPulledOverEditsThatAreWaiting() = runBlocking {
        seedPlaylist("p1", "Mix")
        libraryWriter().renamePlaylist("p1", "Renamed")
        val r = music().refreshPlaylists(force = true)
        assertEquals(RefreshResult.Ok(refreshed = false), r)
        assertEquals(RefreshResult.Ok(refreshed = false), music().refreshPlaylist("p1", force = true))
        assertTrue(requests.isEmpty())
    }

    @Test
    fun reorderKeepsUnavailableEntriesInTheListSentToTheServer() = runBlocking {
        db.playlistDao().upsertPlaylist(PlaylistEntity("p1", "Mix", 2, 0, 1, "manual", unavailableIdsJson = """["gone"]"""))
        libraryWriter().reorderPlaylist("p1", listOf("b", "a"))
        assertEquals(listOf(WriteOp.PlaylistOrder("p1", listOf("b", "a", "gone"))), pending().ops().map { it.second })
    }

    @Test
    fun clearingACoverSendsAnExplicitNullAndSettingOneSendsTheAlbum() = runBlocking {
        seedPlaylist("p1", "Mix")
        handler = { r ->
            if (r.method == "PATCH") json(playlistJson("p1", "Mix")) else json(playlistJson("p1", "Mix"))
        }
        val w = libraryWriter()
        w.setPlaylistCover("p1", null)
        flusher().flush()
        assertEquals("""{"coverAlbumId":null}""", requests.first { it.method == "PATCH" }.body.readUtf8())
        requests.clear()
        val album = com.woodarddigital.soundbucket.core.model.AlbumSummary(
            id = "al1", libraryId = "l", title = "Alb", albumArtist = com.woodarddigital.soundbucket.core.model.ArtistRef("ar", "Art"), coverHash = "h1",
        )
        w.setPlaylistCover("p1", album)
        assertEquals("al1", db.playlistDao().getById("p1")!!.coverAlbumId)
        assertEquals("h1", db.playlistDao().getById("p1")!!.coverHash)
        flusher().flush()
        assertEquals("""{"coverAlbumId":"al1"}""", requests.first { it.method == "PATCH" }.body.readUtf8())
    }

    // ---- podcasts and preferences ----

    @Test
    fun followAndPinAreOptimisticAndSyncAsPutAndDelete() = runBlocking {
        handler = { r ->
            if (r.path!!.startsWith("/api/episodes/")) {
                json("""{"id":"e1","podcastId":"p1","libraryId":"l","title":"E","pinned":true}""")
            } else MockResponse().setResponseCode(204)
        }
        db.podcastDao().upsertPodcast(
            com.woodarddigital.soundbucket.core.database.entity.PodcastEntity("p1", "l", "Show", null, null, "stream", 0, 0, null, false, "ok", null, 1),
        )
        val w = libraryWriter()
        w.setFollowed("p1", true)
        assertTrue(db.podcastDao().getById("p1")!!.followed)
        w.setFollowed("p1", false)
        w.setFollowed("p1", true)
        assertEquals(1, db.outboxDao().count())
        w.setEpisodePinned("e1", true)
        flusher().flush()
        assertEquals(listOf("PUT /api/podcasts/p1/follow", "PUT /api/episodes/e1/pin"), sent())
        assertEquals("""{"pinned":true}""", requests[1].body.readUtf8())
    }

    @Test
    fun autoplayIsSavedLocallyAndSentAsAPreferencePatch() = runBlocking {
        db.syncStateDao().set(MeKeys.ME, """{"id":"u","username":"u","preferences":{"musicAutoplay":true}}""")
        handler = { json("""{"preferences":{"musicAutoplay":false}}""") }
        libraryWriter().setMusicAutoplay(false)
        val saved = db.syncStateDao().get(MeKeys.ME)!!
        assertTrue(saved.contains("\"musicAutoplay\":false"))
        flusher().flush()
        assertEquals("PATCH /api/me/preferences", sent().single())
        assertEquals("""{"musicAutoplay":false}""", requests[0].body.readUtf8())
    }
}
