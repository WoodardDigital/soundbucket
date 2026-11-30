package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.entity.ProgressEntity
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** "Remove from Home" and "Mark as played" on Home's podcast episodes: gone at once, offline too, and the server agrees. */
class HomeHideTest : SyncTestBase() {
    private val gate by lazy { cache() }
    private val events = WriteEvents()

    private fun books() = RoomBooksRepository(
        itemsApi, db.bookDao(), db.bookmarkDao(), db.progressDao(), db.homeRowDao(), db.albumDao(), db.podcastDao(),
        db.outboxDao(), gate, time, db.syncStateDao(),
    )

    private fun me() = RoomMeRepository(authApi, requestsApi, db.libraryDao(), db.syncStateDao(), gate)

    private fun writer() = RoomLibraryWriter(
        db.outboxDao(), db.likesDao(), db.playlistDao(), db.trackDao(), db.albumDao(), db.podcastDao(), db.syncStateDao(),
        time, trigger, lock, events,
    )

    private fun flusher() = RoomOpFlusher(
        db.outboxDao(), musicApi, podcastsApi, progressApi, authApi, db.playlistDao(), db.likesDao(), db.podcastDao(),
        RoomMusicRepository(
            musicApi, progressApi, db.albumDao(), db.artistDao(), db.trackDao(), db.genreDao(), db.playlistDao(),
            db.likesDao(), db.homeRowDao(), db.syncStateDao(), gate, time, db.downloadDao(), PendingWrites(db.outboxDao()), lock,
        ),
        RoomPodcastsRepository(podcastsApi, db.podcastDao(), db.progressDao(), db.syncStateDao(), me(), gate, time, db.downloadDao()),
        me(), PendingWrites(db.outboxDao()), events, time, lock, logger, itemsApi, books(),
    )

    private fun episode(id: String, progress: String = "") =
        """{"kind":"episode","id":"$id","podcastId":"p1","podcastTitle":"Show","libraryId":"lib-p","title":"Ep $id","pubDate":5$progress}"""

    private fun home(continuing: List<String>, fresh: List<String>) =
        """{"continueListening":[${continuing.joinToString(",") { episode(it, ""","progress":{"positionMs":50,"durationMs":1000,"isFinished":false,"updatedAt":20}""") }}],
           "recentlyAdded":[],"shortcuts":[],"newEpisodes":[${fresh.joinToString(",") { episode(it) }}]}"""

    private fun ids(h: HomeData) = (h.continueListening.map { (it as EpisodeSummary).id }) to h.newEpisodes.map { it.id }

    private fun sent() = requests.map { "${it.method} ${it.requestUrl!!.encodedPath}" }

    @Test
    fun removingAnEpisodeHidesItAtOnceAndTheServerHearsOfIt() = runBlocking {
        var served = home(listOf("e1"), listOf("e2", "e3"))
        handler = { r -> if (r.requestUrl!!.encodedPath == "/api/home") json(served) else MockResponse().setResponseCode(204) }
        val repo = books()
        repo.refreshHome()
        writer().setHomeEpisodesHidden(listOf("e1", "e2"), hidden = true)
        assertEquals(emptyList<String>() to listOf("e3"), ids(repo.observeHome().first()!!))
        assertEquals(1, trigger.requests)

        flusher().flush()
        assertEquals("POST /api/home/hidden-episodes", sent().last())
        assertEquals("""{"episodeIds":["e1","e2"]}""", requests.last().body.readUtf8())

        // The next home leaves them out, so the local list is no longer needed.
        served = home(emptyList(), listOf("e3"))
        repo.refreshHome(force = true)
        assertTrue(HomeHidden.get(db.syncStateDao()).isEmpty())
        assertEquals(emptyList<String>() to listOf("e3"), ids(repo.observeHome().first()!!))
    }

    @Test
    fun aHomeFetchedBeforeTheHideReachedTheServerKeepsItHidden() = runBlocking {
        handler = { r -> if (r.requestUrl!!.encodedPath == "/api/home") json(home(listOf("e1"), listOf("e2"))) else MockResponse().setResponseCode(503) }
        val repo = books()
        repo.refreshHome()
        writer().setHomeEpisodesHidden(listOf("e2"), hidden = true)
        repo.refreshHome(force = true)
        assertEquals(setOf("e2"), HomeHidden.get(db.syncStateDao()))
        assertEquals(listOf("e1") to emptyList<String>(), ids(repo.observeHome().first()!!))
    }

    @Test
    fun undoBeforeItIsSentSendsOnlyTheUndo() = runBlocking {
        handler = { r -> if (r.requestUrl!!.encodedPath == "/api/home") json(home(emptyList(), listOf("e2"))) else MockResponse().setResponseCode(204) }
        val repo = books()
        repo.refreshHome()
        val w = writer()
        w.setHomeEpisodesHidden(listOf("e2"), hidden = true)
        w.setHomeEpisodesHidden(listOf("e2"), hidden = false)
        assertEquals(emptyList<String>() to listOf("e2"), ids(repo.observeHome().first()!!))
        assertEquals(1, db.outboxDao().count())
        flusher().flush()
        assertEquals(listOf("DELETE /api/home/hidden-episodes/e2", "GET /api/home"), sent().drop(1))
    }

    @Test
    fun clearingManyEpisodesSendsBatchesOfAHundred() = runBlocking {
        handler = { MockResponse().setResponseCode(204) }
        writer().setHomeEpisodesHidden((1..150).map { "e$it" }, hidden = true)
        flusher().flush()
        assertEquals(List(2) { "POST /api/home/hidden-episodes" }, sent())
        assertEquals(150, HomeHidden.get(db.syncStateDao()).size)
    }

    @Test
    fun aRefusedHideIsPutBackAndExplained() = runBlocking {
        var refused = false
        handler = { r ->
            when {
                r.requestUrl!!.encodedPath == "/api/home" -> json(home(emptyList(), listOf("e2")))
                else -> { refused = true; error(400, "bad_request") }
            }
        }
        val repo = books()
        repo.refreshHome()
        writer().setHomeEpisodesHidden(listOf("e2"), hidden = true)
        val msg = async(start = CoroutineStart.UNDISPATCHED) { events.failures.first() }
        flusher().flush()
        assertTrue(refused)
        assertEquals("Couldn't remove that from Home. It was put back.", msg.await())
        assertEquals(emptyList<String>() to listOf("e2"), ids(repo.observeHome().first()!!))
        assertEquals(0, db.outboxDao().count())
    }

    @Test
    fun aPlayedEpisodeLeavesBothListsAndComesBackWhenUnplayed() = runBlocking {
        routes["/api/home"] = { json(home(listOf("e1"), listOf("e2"))) }
        val repo = books()
        repo.refreshHome()
        db.progressDao().upsertIfNewer(ProgressEntity("episode", "e1", 1000, 1000, true, 30, 30))
        db.progressDao().upsertIfNewer(ProgressEntity("episode", "e2", 1000, 1000, true, 30, 30))
        assertEquals(emptyList<String>() to emptyList<String>(), ids(repo.observeHome().first()!!))
        db.progressDao().upsertIfNewer(ProgressEntity("episode", "e2", 0, 1000, false, null, 40))
        assertEquals(emptyList<String>() to listOf("e2"), ids(repo.observeHome().first()!!))
    }
}
