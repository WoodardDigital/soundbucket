package com.woodarddigital.soundbucket.core.database

import com.woodarddigital.soundbucket.core.database.dao.LikedSort
import com.woodarddigital.soundbucket.core.database.entity.PlaylistSummaryRow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaylistLikesDaoTest : DbTestBase() {
    private val playlists get() = db.playlistDao()
    private val likes get() = db.likesDao()
    private val tracks get() = db.trackDao()

    @Test
    fun playlistTracksKeepOrderAndDuplicatesAndSkipUncachedTracks() = runBlocking {
        tracks.upsertAll(listOf(track("t1"), track("t2"), track("t3")))
        playlists.upsertPlaylist(playlist("p1"))
        playlists.replaceTracks("p1", listOf("t3", "t1", "gone", "t3", "t2"))
        assertEquals(listOf("t3", "t1", "gone", "t3", "t2"), playlists.observeTrackIds("p1").first())
        assertEquals(listOf("t3", "t1", "t3", "t2"), playlists.observeTracks("p1").first().map { it.id })

        playlists.replaceTracks("p1", listOf("t2", "t1"))
        assertEquals(listOf("t2", "t1"), playlists.getTrackIds("p1"))
        assertEquals(listOf("p1"), playlists.observePlaylistIdsContaining("t1").first())
        assertTrue(playlists.observePlaylistIdsContaining("t3").first().isEmpty())
    }

    @Test
    fun deletingAPlaylistCascadesItsSlots() = runBlocking {
        playlists.upsertPlaylist(playlist("p1"))
        playlists.replaceTracks("p1", listOf("t1"))
        playlists.delete("p1")
        assertTrue(playlists.getTrackIds("p1").isEmpty())
    }

    @Test
    fun summaryUpsertKeepsDetailAndReplaceSummariesDropsMissingPlaylists() = runBlocking {
        playlists.replaceDetail(
            playlist("p1", "Mine").copy(createdAt = 5, unavailableIdsJson = "[\"x\"]", unavailableCount = 1, detailFetchedAt = 9),
            listOf("t1", "t2"),
        )
        playlists.upsertPlaylist(playlist("p2", "Other"))
        playlists.upsertPlaylist(playlist("liked", "Liked Songs", kind = "liked"))
        playlists.replaceSummaries(
            listOf(
                PlaylistSummaryRow("p1", "Renamed", 2, 10, 20, "manual", "al-1", "hash"),
                PlaylistSummaryRow("liked", "Liked Songs", 0, 0, 1, "liked", null, null),
            ),
        )
        val p1 = playlists.getById("p1")!!
        assertEquals("Renamed", p1.name)
        assertEquals("al-1", p1.coverAlbumId)
        assertEquals(5L, p1.createdAt)
        assertEquals(1, p1.unavailableCount)
        assertNull(playlists.getById("p2"))
        assertEquals(listOf("t1", "t2"), playlists.getTrackIds("p1"))
        // Liked Songs first, then by name.
        assertEquals(listOf("liked", "p1"), playlists.observeAll().first().map { it.id })
        assertEquals(listOf("p1"), playlists.search("renam").map { it.id })
    }

    @Test
    fun likesAreNewestFirstAndExposeCountAndExists() = runBlocking {
        likes.replaceAll(listOf("t3", "t2", "t1"))
        assertEquals(listOf("t3", "t2", "t1"), likes.observeIds().first())
        assertEquals(3, likes.observeCount().first())

        likes.like("t9")
        assertEquals(listOf("t9", "t3", "t2", "t1"), likes.getIds())
        likes.like(listOf("t8", "t7")) // the first of the batch ends up newest
        assertEquals(listOf("t8", "t7", "t9", "t3"), likes.getIds().take(4))
        likes.like("t2") // already liked: keeps its place
        assertEquals(listOf("t3", "t2", "t1"), likes.getIds().takeLast(3))

        assertTrue(likes.observeIsLiked("t1").first())
        likes.unlike("t1")
        assertFalse(likes.observeIsLiked("t1").first())
        assertFalse(likes.isLiked("t1"))
        assertEquals(5, likes.observeCount().first())

        likes.replaceAll(emptyList())
        assertEquals(0, likes.observeCount().first())
    }

    @Test
    fun likedTracksJoinInLikedOrderAndReportUncachedIds() = runBlocking {
        tracks.upsertAll(
            listOf(
                track("t1", "Charlie", artist = "Bee", albumTitle = "Zoo"),
                track("t2", "alpha", artist = "Cee", albumTitle = "Ark"),
                track("t3", "Bravo", artist = "Ay", albumTitle = "Mid"),
            ),
        )
        likes.replaceAll(listOf("t2", "missing", "t3", "t1"))
        assertEquals(listOf("t2", "t3", "t1"), likes.observeTracks().first().map { it.id })
        assertEquals(listOf("t1", "t3", "t2"), likes.observeTracks(LikedSort.LIKED, descending = false).first().map { it.id })
        assertEquals(listOf("t2", "t3", "t1"), likes.observeTracks(LikedSort.TITLE).first().map { it.id })
        assertEquals(listOf("t3", "t1", "t2"), likes.observeTracks(LikedSort.ARTIST).first().map { it.id })
        assertEquals(listOf("t2", "t3", "t1"), likes.observeTracks(LikedSort.ALBUM).first().map { it.id })
        assertEquals(listOf("missing"), likes.getUncachedIds())
    }
}
