package com.woodarddigital.soundbucket.music

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithText
import com.woodarddigital.soundbucket.core.data.LikedList
import com.woodarddigital.soundbucket.core.database.dao.TrackSort
import com.woodarddigital.soundbucket.core.model.ArtistDetail
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Test
import com.woodarddigital.soundbucket.music.MusicFixtures as F

/** Pictures of the Music root and its detail screens, in the three palettes. */
class MusicScreenshotTest : ScreenshotTest() {
    private val tall = ScreenSize.phoneTall(1900)
    private val actions = MusicRootActions()

    private fun root(tab: MusicTab, block: MusicRootUiState.() -> MusicRootUiState = { this }) =
        MusicRootUiState(
            tab = tab,
            libraries = F.musicLibraries,
            settled = true,
            homeRows = if (tab == MusicTab.OVERVIEW) F.homeRows else emptyList(),
            playlists = if (tab == MusicTab.OVERVIEW) F.playlists else emptyList(),
            albums = if (tab == MusicTab.OVERVIEW) F.albums else emptyList(),
            artists = if (tab == MusicTab.ARTISTS) F.artists else emptyList(),
            genres = if (tab == MusicTab.GENRES) F.genres else emptyList(),
            songs = if (tab == MusicTab.SONGS) F.songs else emptyList(),
            likedIds = setOf("t2", "t4"),
        ).block()

    // --- Music root ---

    @Test fun overview() {
        screenshots.assertScreen("music_overview", size = tall) { MusicRootContent(root(MusicTab.OVERVIEW), actions) }
        screenshots.compose.onNodeWithText("Playlists").assertIsDisplayed()
        screenshots.compose.onAllNodesWithText("Liked Songs").onFirst().assertIsDisplayed()
    }

    @Test fun overviewTablet() {
        screenshots.assertScreen(
            "music_overview",
            themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight),
            size = ScreenSize.Tablet,
        ) { MusicRootContent(root(MusicTab.OVERVIEW), actions) }
    }

    /** Requests on for this person, two that became ready: the top bar's Requests link with its count. */
    @Test fun artistsWithRequests() = screenshots.assertScreen("music_requests_badge", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)) {
        MusicRootContent(root(MusicTab.ARTISTS), actions, requests = com.woodarddigital.soundbucket.requests.RequestsBadge(ready = 2))
    }

    @Test fun artists() = screenshots.assertScreen("music_artists") { MusicRootContent(root(MusicTab.ARTISTS), actions) }

    @Test fun genres() = screenshots.assertScreen("music_genres") { MusicRootContent(root(MusicTab.GENRES), actions) }

    @Test fun songs() = screenshots.assertScreen("music_songs") {
        MusicRootContent(root(MusicTab.SONGS) { copy(songSort = TrackSort.ARTIST) }, actions)
    }

    @Test fun songsTablet() = screenshots.assertScreen(
        "music_songs",
        themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight),
        size = ScreenSize.Tablet,
    ) { MusicRootContent(root(MusicTab.SONGS), actions) }

    @Test fun empty() {
        screenshots.assertScreen("music_empty") {
            MusicRootContent(root(MusicTab.OVERVIEW) { copy(homeRows = emptyList(), playlists = emptyList(), albums = emptyList()) }, actions)
        }
        screenshots.compose.onNodeWithText("No albums yet. Add a music library to get started.").assertIsDisplayed()
    }

    @Test fun emptyGenres() {
        screenshots.assertScreen("music_empty_genres", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)) {
            MusicRootContent(root(MusicTab.GENRES) { copy(genres = emptyList()) }, actions)
        }
        screenshots.compose.onNodeWithText("No genres yet. They come from the genre tags in your music files.").assertIsDisplayed()
    }

    @Test fun errorGenres() {
        screenshots.assertScreen("music_error") {
            MusicRootContent(root(MusicTab.GENRES) { copy(genres = emptyList(), notice = Notice.Failed("Couldn't load genres.")) }, actions)
        }
        screenshots.compose.onNodeWithText("Couldn't load genres.").assertIsDisplayed()
        screenshots.compose.onNodeWithText("Try again").assertIsDisplayed()
    }

    @Test fun offlineNothingCached() {
        screenshots.assertScreen("music_offline_empty", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)) {
            MusicRootContent(root(MusicTab.ARTISTS) { copy(artists = emptyList(), notice = Notice.Offline) }, actions)
        }
        screenshots.compose.onNodeWithText("Can't reach the server.").assertIsDisplayed()
    }

    @Test fun offlineWithCache() {
        screenshots.assertScreen("music_offline", size = tall) {
            MusicRootContent(root(MusicTab.OVERVIEW) { copy(notice = Notice.Offline) }, actions)
        }
        screenshots.compose.onNodeWithText("You're offline. Showing what's saved on this phone.").assertIsDisplayed()
    }

    @Test fun loading() = screenshots.assertScreen("music_loading", themes = listOf(ScreenshotTheme.Modern)) {
        MusicRootContent(root(MusicTab.SONGS) { copy(songs = emptyList(), settled = false) }, actions)
    }

    // --- Album ---

    @Test fun album() {
        screenshots.assertScreen("music_album") {
            AlbumContent(AlbumUiState(DetailState.Ready(F.albumDetail)), {}, {}, {}, {}, {}, {})
        }
        screenshots.compose.onNodeWithText("Album · 2021 · 5 tracks").assertIsDisplayed()
    }

    @Test fun albumMultiDisc() {
        screenshots.assertScreen("music_album_multidisc", size = ScreenSize.phoneTall(1100)) {
            AlbumContent(AlbumUiState(DetailState.Ready(F.multiDiscAlbum)), {}, {}, {}, {}, {}, {})
        }
        screenshots.compose.onNodeWithText("Disc 2").assertIsDisplayed()
    }

    @Test fun albumError() {
        screenshots.assertScreen("music_album_error", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)) {
            AlbumContent(AlbumUiState(DetailState.Failed("Couldn't load this album")), {}, {}, {}, {}, {}, {})
        }
        screenshots.compose.onNodeWithText("Couldn't load this album").assertIsDisplayed()
        screenshots.compose.onNodeWithText("Go back").assertIsDisplayed()
    }

    @Test fun albumOfflineNotCached() {
        screenshots.assertScreen("music_album_offline") {
            AlbumContent(AlbumUiState(DetailState.OfflineUncached), {}, {}, {}, {}, {}, {})
        }
        screenshots.compose.onNodeWithText("You're offline").assertIsDisplayed()
        screenshots.compose.onNodeWithText("This album isn't saved on this phone.").assertIsDisplayed()
    }

    @Test fun albumNotFound() = screenshots.assertScreen("music_album_notfound", themes = listOf(ScreenshotTheme.Modern)) {
        AlbumContent(AlbumUiState(DetailState.NotFound), {}, {}, {}, {}, {}, {})
    }

    // --- Artist ---

    @Test fun artist() = screenshots.assertScreen("music_artist", size = ScreenSize.phoneTall(1300)) {
        ArtistContent(ArtistUiState(DetailState.Ready(F.artistDetail)), {}, {}, {}, {})
    }

    @Test fun artistNoAlbums() = screenshots.assertScreen("music_artist_empty", themes = listOf(ScreenshotTheme.Modern)) {
        ArtistContent(ArtistUiState(DetailState.Ready(ArtistDetail(F.artists[2]))), {}, {}, {}, {})
    }

    // --- Genre ---

    @Test fun genre() = screenshots.assertScreen("music_genre", size = ScreenSize.phoneTall(1500)) {
        GenreContent(GenreUiState(DetailState.Ready(F.genreDetail), hasMore = true, likedIds = setOf("t3")), {}, {}, {}, {}, {}, {})
    }

    // --- Liked ---

    @Test fun liked() {
        screenshots.assertScreen("music_liked", size = ScreenSize.phoneTall(1200)) {
            LikedContent(LikedUiState(load = DetailState.Ready(F.likedList), likedIds = F.songs.map { it.id }.toSet()), {}, {}, {}, {}, {}, {}, {})
        }
        screenshots.compose.onNodeWithText("42 songs · 2 hr 35 min").assertIsDisplayed()
    }

    @Test fun likedEmpty() {
        screenshots.assertScreen("music_liked_empty", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)) {
            LikedContent(LikedUiState(load = DetailState.Ready(LikedList(emptyList(), 0, 0, 0))), {}, {}, {}, {}, {}, {}, {})
        }
        screenshots.compose.onNodeWithText("Tap the heart on any song to save it here.").assertIsDisplayed()
    }

    @Test fun likedOffline() {
        screenshots.assertScreen("music_liked_offline", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)) {
            LikedContent(LikedUiState(load = DetailState.OfflineUncached), {}, {}, {}, {}, {}, {}, {})
        }
        screenshots.compose.onNodeWithText("Liked Songs isn't available without a connection yet.").assertIsDisplayed()
    }

    // --- Playlist ---

    @Test fun playlistManual() = screenshots.assertScreen("music_playlist", size = ScreenSize.phoneTall(1200)) {
        PlaylistContent(PlaylistUiState(DetailState.Ready(F.manualPlaylist)), {}, {}, {}, {})
    }

    @Test fun playlistSmart() {
        screenshots.assertScreen("music_playlist_smart", size = ScreenSize.phoneTall(1200)) {
            PlaylistContent(PlaylistUiState(DetailState.Ready(F.smartPlaylist)), {}, {}, {}, {})
        }
        screenshots.compose.onNodeWithText("Smart").assertIsDisplayed()
    }

    @Test fun playlistUnavailable() {
        screenshots.assertScreen("music_playlist_unavailable", size = ScreenSize.phoneTall(1200)) {
            PlaylistContent(PlaylistUiState(DetailState.Ready(F.manualPlaylist.copy(unavailableCount = 3))), {}, {}, {}, {})
        }
        screenshots.compose.onNodeWithText(unavailableWarning(3)).assertIsDisplayed()
    }

    @Test fun playlistEmpty() {
        screenshots.assertScreen("music_playlist_empty", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)) {
            PlaylistContent(PlaylistUiState(DetailState.Ready(F.manualPlaylist.copy(trackCount = 0, durationMs = 0, tracks = emptyList()))), {}, {}, {}, {})
        }
        screenshots.compose.onNodeWithText("Nothing here yet. Add songs from an album or the Songs tab.").assertIsDisplayed()
    }

    @Test fun playlistSmartEmpty() = screenshots.assertScreen("music_playlist_smart_empty", themes = listOf(ScreenshotTheme.Modern)) {
        PlaylistContent(PlaylistUiState(DetailState.Ready(F.smartPlaylist.copy(trackCount = 0, durationMs = 0, tracks = emptyList()))), {}, {}, {}, {})
    }

    @Test fun playlistNotFound() = screenshots.assertScreen("music_playlist_notfound", themes = listOf(ScreenshotTheme.Modern)) {
        PlaylistContent(PlaylistUiState(DetailState.NotFound), {}, {}, {}, {})
    }
}
