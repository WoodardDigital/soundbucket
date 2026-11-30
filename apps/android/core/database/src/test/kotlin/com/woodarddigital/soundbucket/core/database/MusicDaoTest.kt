package com.woodarddigital.soundbucket.core.database

import com.woodarddigital.soundbucket.core.database.dao.AlbumSort
import com.woodarddigital.soundbucket.core.database.dao.TrackSort
import com.woodarddigital.soundbucket.core.database.entity.AlbumSummaryRow
import com.woodarddigital.soundbucket.core.database.entity.ArtistAlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.ArtistEntity
import com.woodarddigital.soundbucket.core.database.entity.GenreEntity
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MusicDaoTest : DbTestBase() {
    private val albums get() = db.albumDao()
    private val artists get() = db.artistDao()
    private val tracks get() = db.trackDao()
    private val genres get() = db.genreDao()

    private suspend fun seedAlbums() {
        albums.upsertAlbum(album("a1", "Beta", artist = "Zed", year = 1999, addedAt = 10))
        albums.upsertAlbum(album("a2", "alpha", artist = "Amy", year = 2005, addedAt = 30))
        albums.upsertAlbum(album("a3", "Gamma", artist = "Max", year = null, addedAt = 20, libraryId = "lib-2"))
    }

    private suspend fun albumIds(
        sort: AlbumSort,
        descending: Boolean = sort.defaultDescending,
        library: String? = null,
        query: String? = null,
        limit: Int = -1,
    ) = albums.observeList(library, query, sort, descending, limit).first().map { it.id }

    @Test
    fun albumSorts() = runBlocking {
        seedAlbums()
        assertEquals(listOf("a2", "a3", "a1"), albumIds(AlbumSort.ADDED))
        assertEquals(listOf("a2", "a1", "a3"), albumIds(AlbumSort.TITLE))
        assertEquals(listOf("a2", "a3", "a1"), albumIds(AlbumSort.ARTIST))
        assertEquals(listOf("a2", "a1", "a3"), albumIds(AlbumSort.YEAR))
        assertEquals(listOf("a3", "a1", "a2"), albumIds(AlbumSort.YEAR, descending = false)) // null year first ascending
    }

    @Test
    fun albumFilters() = runBlocking {
        seedAlbums()
        assertEquals(listOf("a3"), albumIds(AlbumSort.ADDED, library = "lib-2"))
        assertEquals(listOf("a1"), albumIds(AlbumSort.ADDED, query = "zed")) // album artist matches
        assertEquals(listOf("a2", "a3"), albumIds(AlbumSort.ADDED, limit = 2))
        assertEquals(listOf("a2"), albums.search("ALPH").map { it.id })
    }

    @Test
    fun albumSummaryUpsertKeepsDetail() = runBlocking {
        albums.upsertAlbum(album("a1").copy(discCount = 2, genresJson = "[]", detailFetchedAt = 9, canDownload = true))
        albums.upsertSummaries(listOf(AlbumSummaryRow("a1", "lib-m", "Renamed", "ar-x", "X", 2001, "ep", 3, 5, null, 7)))
        val a = albums.getById("a1")!!
        assertEquals("Renamed", a.title)
        assertEquals(2, a.discCount)
        assertEquals(9L, a.detailFetchedAt)
    }

    @Test
    fun artistsByNameAndAlbumLinks() = runBlocking {
        seedAlbums()
        artists.upsertAll(
            listOf(
                ArtistEntity("ar-Zed", "lib-m", "zed", 1, 3),
                ArtistEntity("ar-Amy", "lib-m", "Amy", 1, 3),
                ArtistEntity("ar-Max", "lib-2", "Max", 1, 3),
            ),
        )
        assertEquals(listOf("ar-Amy", "ar-Max", "ar-Zed"), artists.observeByName().first().map { it.id })
        assertEquals(listOf("ar-Max"), artists.observeByName(libraryId = "lib-2").first().map { it.id })
        assertEquals(listOf("ar-Amy"), artists.observeByName(query = "am").first().map { it.id })
        assertEquals(listOf("ar-Amy"), artists.search("amy").map { it.id })

        artists.replaceAlbumLinks("ar-Amy", albumIds = listOf("a2"), appearsOnIds = listOf("a1", "a2"))
        assertEquals(listOf("a2"), artists.observeAlbums("ar-Amy").first().map { it.id })
        assertEquals(listOf("a1"), artists.observeAlbums("ar-Amy", ArtistAlbumEntity.ROLE_APPEARS_ON).first().map { it.id })
        artists.replaceAlbumLinks("ar-Amy", albumIds = emptyList(), appearsOnIds = emptyList())
        assertTrue(artists.observeAlbums("ar-Amy").first().isEmpty())
        assertEquals(listOf("a2"), albums.observeByAlbumArtist("ar-Amy").first().map { it.id })
    }

    @Test
    fun albumTracksOrderedByDiscThenNumberNullsLast() = runBlocking {
        tracks.upsertAll(
            listOf(
                track("t4", "Four", disc = 2, number = 1),
                track("t2", "Two", disc = 1, number = 2),
                track("t1", "One", disc = 1, number = 1),
                track("t9", "Nine", disc = 1, number = null),
                track("tx", "Other", albumId = "al-2"),
            ),
        )
        assertEquals(listOf("t1", "t2", "t9", "t4"), tracks.observeByAlbum("al-1").first().map { it.id })
        assertEquals(4, tracks.getByAlbum("al-1").size)
    }

    @Test
    fun trackListSortsFiltersAndSearches() = runBlocking {
        albums.upsertAlbum(album("al-1", addedAt = 100))
        albums.upsertAlbum(album("al-2", addedAt = 200))
        tracks.upsertAll(
            listOf(
                track("t1", "Charlie", albumId = "al-1", albumTitle = "Zoo", artist = "Bee"),
                track("t2", "alpha", albumId = "al-2", albumTitle = "Ark", artist = "Cee"),
                track("t3", "Bravo", albumId = "al-1", albumTitle = "Zoo", artist = "Ay", libraryId = "lib-2", number = 2),
            ),
        )
        suspend fun ids(sort: TrackSort, desc: Boolean = sort.defaultDescending, q: String? = null, lib: String? = null) =
            tracks.observeList(lib, q, sort, desc).first().map { it.id }
        assertEquals(listOf("t2", "t3", "t1"), ids(TrackSort.TITLE))
        assertEquals(listOf("t1", "t3", "t2"), ids(TrackSort.TITLE, desc = true))
        assertEquals(listOf("t3", "t1", "t2"), ids(TrackSort.ARTIST))
        assertEquals(listOf("t2", "t1", "t3"), ids(TrackSort.ALBUM))
        assertEquals(listOf("t2", "t1", "t3"), ids(TrackSort.ADDED)) // newest album first, ties by track order
        assertEquals(listOf("t3"), ids(TrackSort.TITLE, lib = "lib-2"))
        assertEquals(listOf("t1", "t3"), ids(TrackSort.TITLE, desc = true, q = "zoo")) // album title matches
        assertEquals(listOf("t3"), tracks.search("ay").map { it.id })
    }

    @Test
    fun replaceAlbumTracksRemovesTracksGoneFromTheAlbum() = runBlocking {
        tracks.upsertAll(listOf(track("t1"), track("t2"), track("other", albumId = "al-2")))
        tracks.replaceAlbumTracks("al-1", listOf(track("t1", "Renamed"), track("t3", number = 3)))
        assertEquals(setOf("t1", "t3"), tracks.getByAlbum("al-1").map { it.id }.toSet())
        assertEquals("Renamed", tracks.getById("t1")!!.title)
        assertEquals(1, tracks.getByAlbum("al-2").size)
        tracks.replaceAlbumTracks("al-1", emptyList())
        assertTrue(tracks.getByAlbum("al-1").isEmpty())
        assertNull(tracks.getById("t1"))
    }

    @Test
    fun genresByLibraryAndTrackAndAlbumLinks() = runBlocking {
        seedAlbums()
        tracks.upsertAll(listOf(track("t1"), track("t2"), track("t3")))
        genres.upsertAll(
            listOf(
                GenreEntity("g-rock", "lib-m", "Rock", 1, 2),
                GenreEntity("g-ambient", "lib-m", "ambient", 1, 1),
                GenreEntity("g-jazz", "lib-2", "Jazz", 1, 1),
            ),
        )
        assertEquals(listOf("g-ambient", "g-jazz", "g-rock"), genres.observeByLibrary(null).first().map { it.id })
        assertEquals(listOf("g-jazz"), genres.observeByLibrary("lib-2").first().map { it.id })
        assertEquals(listOf("g-rock"), genres.search("roc").map { it.id })

        genres.replaceGenreDetail(GenreEntity("g-rock", "lib-m", "Rock", 2, 3), listOf("a1", "a2"), listOf("t3", "t1"))
        assertEquals(listOf("t3", "t1"), tracks.observeByGenre("g-rock").first().map { it.id })
        assertEquals(listOf("t3"), tracks.observeByGenre("g-rock", limit = 1).first().map { it.id })
        assertEquals(listOf("a2", "a1"), albums.observeByGenre("g-rock").first().map { it.id })

        // Second page continues the order; offset 0 restarts it.
        genres.replaceGenreDetail(GenreEntity("g-rock", "lib-m", "Rock", 2, 3), listOf("a1"), listOf("t2"), firstPosition = 2)
        assertEquals(listOf("t3", "t1", "t2"), tracks.observeByGenre("g-rock").first().map { it.id })
        genres.replaceGenreDetail(GenreEntity("g-rock", "lib-m", "Rock", 2, 3), listOf("a1"), listOf("t2"))
        assertEquals(listOf("t2"), tracks.observeByGenre("g-rock").first().map { it.id })

        genres.replaceAlbumGenres("a2", listOf("g-jazz"))
        assertEquals(listOf("a2"), albums.observeByGenre("g-jazz").first().map { it.id })
    }
}
