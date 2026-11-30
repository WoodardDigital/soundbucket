package com.woodarddigital.soundbucket.core.download

import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.database.SoundBucketDatabase
import com.woodarddigital.soundbucket.core.database.entity.AlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.BookEntity
import com.woodarddigital.soundbucket.core.database.entity.BookFileEntity
import com.woodarddigital.soundbucket.core.database.entity.EpisodeEntity
import com.woodarddigital.soundbucket.core.database.entity.PlaylistEntity
import com.woodarddigital.soundbucket.core.database.entity.PodcastEntity
import com.woodarddigital.soundbucket.core.database.entity.TrackEntity
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

private class FakeRefresher : SourceRefresher {
    var result: RefreshResult = RefreshResult.Ok()
    val asked = mutableListOf<String>()
    override suspend fun book(id: String) = result.also { asked += "book:$id" }
    override suspend fun album(id: String) = result.also { asked += "album:$id" }
    override suspend fun playlist(id: String) = result.also { asked += "playlist:$id" }
    override suspend fun liked() = result.also { asked += "liked" }
    override suspend fun episode(id: String) = result.also { asked += "episode:$id" }
}

@RunWith(RobolectricTestRunner::class)
class RoomDownloadSourcesTest {
    private lateinit var db: SoundBucketDatabase
    private lateinit var sources: RoomDownloadSources
    private val refresher = FakeRefresher()

    @Before fun setUp() {
        db = memoryDb()
        sources = RoomDownloadSources(refresher, db.bookDao(), db.albumDao(), db.trackDao(), db.playlistDao(), db.likesDao(), db.podcastDao())
    }

    @After fun tearDown() = db.close()

    private fun track(id: String, albumId: String = "al1", can: Boolean = true, size: Long = 100) = TrackEntity(
        id = id, albumId = albumId, albumTitle = "Album", libraryId = "lib", disc = 1, number = 1, title = id, artistsJson = "[]",
        artistsText = "A", albumArtistId = "ar", albumArtistName = "A", durationMs = 1000, size = size, mime = "audio/mpeg",
        coverHash = null, canDownload = can,
    )

    private fun album(can: Boolean?) = AlbumEntity(
        "al1", "lib", "Album", "ar", "Artist", 2000, "album", 3, 1, null, 1, canDownload = can,
    )

    private fun plan(kind: String, id: String) = runBlocking { sources.plan(kind, id) }

    @Test fun aBookPlanListsEveryFileWithItsDownloadPath() = runBlocking {
        val book = BookEntity("b1", "lib", "Title", null, "[]", "[]", "[]", "Ann Author", 1, "h", 1, canDownload = true, detailFetchedAt = 1)
        db.bookDao().replaceDetail(
            book,
            listOf(
                BookFileEntity("f1", "b1", 0, 0, 10, 500, "audio/mpeg", null, null, "/api/items/b1/files/f1/download"),
                BookFileEntity("f2", "b1", 1, 10, 10, 700, "audio/mpeg", null, null, ""),
            ),
            emptyList(),
        )
        val p = (plan("book", "b1") as PlanResult.Ok).plan
        assertEquals(listOf("f1", "f2"), p.files.map { it.fileId })
        assertEquals(listOf(500L, 700L), p.files.map { it.size })
        assertEquals("/api/items/b1/files/f2/download", p.files[1].urlPath)
        assertEquals("Ann Author", p.subtitle)
        assertEquals(listOf("book:b1"), refresher.asked)
    }

    @Test fun aBookWithoutCanDownloadIsForbiddenAndOneWithoutDetailUnavailable() = runBlocking {
        db.bookDao().replaceDetail(BookEntity("b1", "lib", "T", null, "[]", "[]", "[]", "", 1, null, 1, canDownload = false, detailFetchedAt = 1),
            listOf(BookFileEntity("f1", "b1", 0, 0, 1, 1, null, null, null, "/x")), emptyList())
        assertEquals(PlanResult.Forbidden, plan("book", "b1"))
        db.bookDao().upsertBook(BookEntity("b2", "lib", "T", null, "[]", "[]", "[]", "", 1, null, 1))
        assertEquals(PlanResult.Unavailable, plan("book", "b2"))
        assertEquals(PlanResult.Unavailable, plan("book", "missing"))
    }

    @Test fun anAlbumPlanSkipsTracksTheAccountCannotDownload() = runBlocking {
        db.albumDao().upsertAlbum(album(true))
        db.trackDao().upsertAll(listOf(track("t1"), track("t2", can = false), track("t3")))
        val p = (plan("album", "al1") as PlanResult.Ok).plan
        assertEquals(listOf("t1", "t3"), p.files.map { it.ownerId })
        assertEquals(1, p.skipped)
        assertEquals("/api/tracks/t1/download", p.files[0].urlPath)
    }

    @Test fun anAlbumWithoutCanDownloadIsForbidden() = runBlocking {
        db.albumDao().upsertAlbum(album(false))
        db.trackDao().upsertAll(listOf(track("t1")))
        assertEquals(PlanResult.Forbidden, plan("album", "al1"))
    }

    @Test fun aPlaylistIsFrozenAsItIsNowWithItsSignature() = runBlocking {
        db.trackDao().upsertAll(listOf(track("t1"), track("t2"), track("t3", can = false)))
        db.playlistDao().replaceDetail(
            PlaylistEntity("pl", "Mix", 4, 1, 1, kind = "smart", contentHash = "h1"),
            listOf("t2", "t1", "t3", "ghost", "t1"),
        )
        val first = (plan("playlist", "pl") as PlanResult.Ok).plan
        // order kept, duplicates folded, the uncached and the not-downloadable skipped and counted
        assertEquals(listOf("t2", "t1"), first.files.map { it.ownerId })
        assertEquals(2, first.skipped)
        db.playlistDao().replaceDetail(PlaylistEntity("pl", "Mix", 4, 1, 1, kind = "smart", contentHash = "h2"), listOf("t2", "t1", "t3", "ghost", "t1"))
        // same tracks, new smart hash: a different signature (the playlist reshuffled or its rules changed)
        assertNotEquals(first.signature, (plan("playlist", "pl") as PlanResult.Ok).plan.signature)
    }

    @Test fun aPlaylistOfOnlyUndownloadableTracksIsForbidden() = runBlocking {
        db.trackDao().upsertAll(listOf(track("t1", can = false)))
        db.playlistDao().replaceDetail(PlaylistEntity("pl", "Mix", 1, 1, 1), listOf("t1"))
        assertEquals(PlanResult.Forbidden, plan("playlist", "pl"))
    }

    @Test fun likedSongsAreSnapshottedNewestFirstFromTheLikedIds() = runBlocking {
        db.trackDao().upsertAll(listOf(track("t1"), track("t2")))
        db.likesDao().replaceAll(listOf("t2", "t1"))
        val p = (plan("liked", "liked") as PlanResult.Ok).plan
        assertEquals("Liked Songs", p.title)
        assertEquals(listOf("t2", "t1"), p.files.map { it.ownerId })
        assertEquals(listOf("liked"), refresher.asked)
    }

    @Test fun anEpisodePlanUsesAudioExtractionOnlyForVideoWithoutKeepVideo() = runBlocking {
        db.podcastDao().upsertPodcast(
            PodcastEntity("p1", "lib", "Show", null, null, "stream", 1, 1, null, true, "ok", null, 1, keepVideo = false),
        )
        db.podcastDao().upsertEpisode(episode("audio", "audio", can = true))
        db.podcastDao().upsertEpisode(episode("vid", "video", can = true))
        val audio = (plan("episode", "audio") as PlanResult.Ok).plan.files.single()
        assertEquals("/api/episodes/audio/fetch?dl=1", audio.urlPath)
        assertFalse(audio.needsAudioPrep)
        val video = (plan("episode", "vid") as PlanResult.Ok).plan.files.single()
        assertEquals("/api/episodes/vid/fetch?dl=1&audio=1", video.urlPath)
        assertTrue(video.needsAudioPrep)

        db.podcastDao().upsertPodcast(
            PodcastEntity("p1", "lib", "Show", null, null, "stream", 1, 1, null, true, "ok", null, 1, keepVideo = true),
        )
        assertEquals("/api/episodes/vid/fetch?dl=1", (plan("episode", "vid") as PlanResult.Ok).plan.files.single().urlPath)
    }

    @Test fun anEpisodeWithoutCanDownloadIsForbidden() = runBlocking {
        db.podcastDao().upsertEpisode(episode("e", "audio", can = false))
        assertEquals(PlanResult.Forbidden, plan("episode", "e"))
    }

    @Test fun aServer404IsGone() = runBlocking {
        db.albumDao().upsertAlbum(album(true))
        refresher.result = RefreshResult.Error("not_found", "nope", 404)
        assertEquals(PlanResult.Gone, plan("album", "al1"))
        assertEquals(PlanResult.Gone, plan("episode", "x"))
        // any other failure falls back to the cached copy
        refresher.result = RefreshResult.Offline
        db.trackDao().upsertAll(listOf(track("t1")))
        assertTrue(plan("album", "al1") is PlanResult.Ok)
    }

    @Test fun signaturesChangeWithTheContentOnly() {
        assertEquals(signatureOf(listOf("a", "b")), signatureOf(listOf("a", "b")))
        assertNotEquals(signatureOf(listOf("a", "b")), signatureOf(listOf("b", "a")))
        assertNotEquals(signatureOf(listOf("a")), signatureOf(listOf("a"), "x"))
    }

    private fun episode(id: String, kind: String, can: Boolean) = EpisodeEntity(
        id, "p1", "Show", "lib", "Ep $id", 1, 1000, kind, null, null, "full", false, false, false, can, null, enclosureSize = 4000,
    )
}
