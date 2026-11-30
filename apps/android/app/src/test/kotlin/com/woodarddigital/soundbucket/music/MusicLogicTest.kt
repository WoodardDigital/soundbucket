package com.woodarddigital.soundbucket.music

import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.MusicHomeRow
import com.woodarddigital.soundbucket.core.model.UserPreferences
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import com.woodarddigital.soundbucket.music.MusicFixtures as F

class MusicLogicTest {
    // --- tab resolution ---

    @Test fun routeArgWinsOverPreference() {
        assertEquals(MusicTab.SONGS, resolveMusicTab("songs", "artists"))
        assertEquals(MusicTab.GENRES, resolveMusicTab("genres", null))
        assertEquals(MusicTab.ARTISTS, resolveMusicTab("artists", "songs"))
    }

    @Test fun theOldAlbumsNameOpensOverviewEvenWithAPreference() {
        assertEquals(MusicTab.OVERVIEW, resolveMusicTab("albums", "genres"))
    }

    @Test fun playlistsIsATabOfItsOwn() {
        assertEquals(
            listOf("Overview", "Playlists", "Artists", "Genres", "Songs"),
            MusicTab.entries.map { it.label },
        )
        assertEquals(MusicTab.PLAYLISTS, resolveMusicTab("playlists", "songs"))
        assertEquals(MusicTab.PLAYLISTS, resolveMusicTab(null, "playlists"))
        assertEquals(MusicTab.SONGS, resolveMusicTab("songs", "playlists"))
    }

    @Test fun anUnknownPreferenceFromANewerServerFallsBackToOverview() {
        assertEquals(MusicTab.OVERVIEW, resolveMusicTab(null, "podcasts"))
        assertEquals(MusicTab.OVERVIEW, resolveMusicTab("nonsense", "podcasts"))
        assertEquals(MusicTab.OVERVIEW, resolveMusicTab(null, "PLAYLISTS"))
    }

    @Test fun preferenceThenOverview() {
        assertEquals(MusicTab.GENRES, resolveMusicTab(null, "genres"))
        assertEquals(MusicTab.ARTISTS, resolveMusicTab("nonsense", "artists"))
        assertEquals(MusicTab.OVERVIEW, resolveMusicTab(null, null))
        assertEquals(MusicTab.OVERVIEW, resolveMusicTab("", "bogus"))
    }

    // --- default library ---

    private fun snapshot(pref: String?, libs: List<MeLibrary> = F.musicLibraries + MeLibrary("b1", "Books", "book", "listener")) =
        MeSnapshot(libraries = libs, preferences = UserPreferences(musicLibrary = pref))

    @Test fun defaultLibraryComesFromThePreference() {
        assertEquals("m2", resolveMusicLibrary(null, snapshot("m2")))
        assertNull(resolveMusicLibrary(null, snapshot(null)))
    }

    @Test fun goneOrWrongKindDefaultMeansAllLibraries() {
        assertNull(resolveMusicLibrary(null, snapshot("gone")))
        assertNull(resolveMusicLibrary(null, snapshot("b1")))
    }

    @Test fun pickedLibraryBeatsTheDefault() {
        assertEquals("m1", resolveMusicLibrary(LibraryChoice("m1"), snapshot("m2")))
        assertNull(resolveMusicLibrary(LibraryChoice(null), snapshot("m2")))
        // A picked library that has disappeared falls back to the default.
        assertEquals("m2", resolveMusicLibrary(LibraryChoice("gone"), snapshot("m2")))
    }

    // --- home rows ---

    @Test fun homeRowsWithoutItemsAreDropped() {
        val rows = listOf(
            MusicHomeRow.Recent(items = emptyList()),
            MusicHomeRow.JumpBack(items = F.albums.take(3)),
            MusicHomeRow.TopMonth(items = emptyList()),
            MusicHomeRow.Added(items = F.albums.take(1)),
            MusicHomeRow.Rediscover(items = emptyList()),
        )
        assertEquals(listOf("jump_back", "added"), visibleHomeRows(rows).map { it.id })
        assertTrue(visibleHomeRows(null).isEmpty())
        assertEquals(5, visibleHomeRows(F.homeRows).size)
    }

    // --- detail state ---

    @Test fun cachedDataAlwaysWins() {
        val ready = detailState("x", RefreshResult.Offline, "album", "Couldn't load this album")
        assertEquals(DetailState.Ready("x", Notice.Offline), ready)
        val failed = detailState("x", RefreshResult.Error("server_error", "boom", 500), "album", "Couldn't load this album")
        assertEquals(DetailState.Ready("x", Notice.Failed("Couldn't load album.")), failed)
        assertEquals(DetailState.Ready("x", null), detailState("x", RefreshResult.Ok(), "album", "f"))
        assertEquals(DetailState.Ready("x", null), detailState("x", null, "album", "f"))
    }

    @Test fun noDataSaysWhy() {
        val f = "Couldn't load this genre"
        assertEquals(DetailState.Loading, detailState<String>(null, null, "genre", f))
        assertEquals(DetailState.OfflineUncached, detailState<String>(null, RefreshResult.Offline, "genre", f))
        assertEquals(DetailState.NotFound, detailState<String>(null, RefreshResult.Error("not_found", "nope", 404), "genre", f))
        assertEquals(DetailState.Failed(f), detailState<String>(null, RefreshResult.Error("server_error", "boom", 500), "genre", f))
    }

    @Test fun goneOnTheServerKeepsTheCopyWithANote() {
        val s = detailState("x", RefreshResult.Error("not_found", "nope", 404), "album", "f")
        assertEquals(DetailState.Ready("x", Notice.Failed("No longer on the server.")), s)
    }

    // --- formatting ---

    @Test fun albumMetaLine() {
        assertEquals("Album · 2021 · 5 tracks", albumMeta(F.albumDetail))
        assertEquals("Compilation · 2017 · 6 tracks · 2 discs · 1 hr 23 min", albumMeta(F.multiDiscAlbum))
        assertEquals(
            "Album · 1 track · 1 hr 5 min",
            albumMeta(F.albumDetail.copy(year = null, trackCount = 1, durationMs = 3_900_000)),
        )
    }

    @Test fun discSubheadersOnlyForSeveralDiscs() {
        assertTrue(albumRows(F.albumDetail).none { it is AlbumRow.Disc })
        val rows = albumRows(F.multiDiscAlbum)
        assertEquals(listOf(1, 2), rows.filterIsInstance<AlbumRow.Disc>().map { it.number })
        assertEquals(8, rows.size)
        assertTrue(rows[0] is AlbumRow.Disc && rows[4] is AlbumRow.Disc)
    }

    @Test fun playlistSubtitles() {
        assertEquals("42 songs", playlistSub(F.playlists[0]))
        assertEquals("18 songs · 1 hr 13 min", playlistSub(F.playlists[1]))
        assertEquals("Smart · 100 songs · 6 hr 7 min", playlistSub(F.playlists[2]))
        assertEquals("1 song · 3 min", playlistSub(F.playlists[3]))
    }

    @Test fun likedAndPlaylistMeta() {
        assertEquals("42 songs · 2 hr 35 min", likedMeta(F.likedList))
        assertEquals("1 song", likedMeta(F.likedList.copy(total = 1, durationMs = 0)))
        assertEquals("6 songs · 22 min", playlistMeta(F.manualPlaylist))
        assertEquals(
            "3 unavailable. Some songs are not available right now. They'll return if the files come back.",
            unavailableWarning(3),
        )
    }

    @Test fun trackSubtitleUsesArtistsAndAlbum() {
        val t = F.songs[0]
        assertEquals("Nina Vale · Night Bus to Nowhere", trackSubtitle(t))
        assertEquals("Nina Vale · Night Bus to Nowhere", trackSubtitle(t.copy(artists = emptyList())))
    }

    @Test fun emptyAndErrorCopy() {
        assertEquals("No songs yet.", emptyText(MusicTab.SONGS))
        assertEquals("No artists yet.", emptyText(MusicTab.ARTISTS))
        assertEquals("No genres yet. They come from the genre tags in your music files.", emptyText(MusicTab.GENRES))
        assertEquals("Can't reach the server.", emptyErrorMessage(MusicRootUiState(notice = Notice.Offline)))
        assertEquals(
            "Couldn't load genres.",
            emptyErrorMessage(MusicRootUiState(tab = MusicTab.GENRES, notice = Notice.Failed("Couldn't load genres."))),
        )
    }

    @Test fun loadingOnlyWhileNothingIsCachedAndUnsettled() {
        assertTrue(MusicRootUiState().loading)
        assertTrue(!MusicRootUiState(settled = true).loading)
        assertTrue(!MusicRootUiState(albums = F.albums).loading)
    }
}
