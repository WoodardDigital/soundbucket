package com.woodarddigital.soundbucket.music

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithText

import com.woodarddigital.soundbucket.core.data.LikedList
import com.woodarddigital.soundbucket.home.PinToHomeTags
import com.woodarddigital.soundbucket.player.LocalPlayerUi
import com.woodarddigital.soundbucket.player.PlayerUi
import com.woodarddigital.soundbucket.player.RecordingPlayerClient
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import com.woodarddigital.soundbucket.screenshot.flush
import com.woodarddigital.soundbucket.screenshot.tap
import com.woodarddigital.soundbucket.shares.LocalShareUi
import com.woodarddigital.soundbucket.shares.ShareKind
import com.woodarddigital.soundbucket.shares.ShareTarget
import com.woodarddigital.soundbucket.shares.ShareUi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.junit.Assert.assertEquals
import org.junit.Test
import com.woodarddigital.soundbucket.music.MusicFixtures as F
import com.woodarddigital.soundbucket.core.player.PlayerState as CorePlayerState

private class RecordingShareUi(on: Boolean, playlists: Boolean) : ShareUi {
    override val enabled: StateFlow<Boolean> = MutableStateFlow(on)
    override val playlistEnabled: StateFlow<Boolean> = MutableStateFlow(on && playlists)
    val opened = mutableListOf<ShareTarget>()
    override fun open(target: ShareTarget) { opened += target }
    override fun openLoaded(state: CorePlayerState) = Unit
}

/** "Share playlist" in the playlist menu and the Liked Songs menu: shown only when the server allows it. */
class PlaylistShareMenuTest : ScreenshotTest() {
    private val client = RecordingPlayerClient()

    private fun page(share: ShareUi, playlist: com.woodarddigital.soundbucket.core.model.PlaylistDetail = F.manualPlaylist) {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1700)) {
            CompositionLocalProvider(LocalLibraryUi provides FakeLibraryUi(), LocalPlayerUi provides PlayerUi(client) {}, LocalShareUi provides share) {
                PlaylistContent(PlaylistUiState(DetailState.Ready(playlist)), {}, {}, {}, {})
            }
        }
        screenshots.flush()
    }

    private fun liked(share: ShareUi, list: LikedList = F.likedList, hasMore: Boolean = false) {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1700)) {
            CompositionLocalProvider(LocalLibraryUi provides FakeLibraryUi(), LocalPlayerUi provides PlayerUi(client) {}, LocalShareUi provides share) {
                LikedContent(LikedUiState(load = DetailState.Ready(list), hasMore = hasMore), {}, {}, {}, {}, {}, {}, {})
            }
        }
        screenshots.flush()
    }

    @Test fun aManualPlaylistOffersShareWhenTheServerAllowsIt() {
        val share = RecordingShareUi(true, true)
        page(share)
        screenshots.tap(PlaylistPageTags.More)
        screenshots.compose.onNodeWithText("Share playlist").assertExists()
        screenshots.tap("pl_share")
        val t = share.opened.single()
        assertEquals(ShareKind.Playlist, t.kind)
        assertEquals("p1", t.id)
        assertEquals(F.manualPlaylist.tracks.size, t.trackCount)
        assertEquals(F.manualPlaylist.tracks.maxOf { it.durationMs }, t.longestSongMs)
    }

    @Test fun aSmartPlaylistOffersItToo() {
        page(RecordingShareUi(true, true), F.smartPlaylist)
        screenshots.tap(PlaylistPageTags.More)
        screenshots.compose.onNodeWithText("Share playlist").assertExists()
    }

    @Test fun itIsHiddenWhenPlaylistLinksAreOff() {
        page(RecordingShareUi(true, false))
        screenshots.tap(PlaylistPageTags.More)
        assertEquals(0, screenshots.compose.onAllNodesWithTag("pl_share").fetchSemanticsNodes().size)
        screenshots.compose.onNodeWithText("Rename").assertExists()
    }

    @Test fun itIsHiddenWhenSharingIsOff() {
        page(RecordingShareUi(false, true))
        screenshots.tap(PlaylistPageTags.More)
        assertEquals(0, screenshots.compose.onAllNodesWithTag("pl_share").fetchSemanticsNodes().size)
    }

    @Test fun anEmptyPlaylistHasNothingToShare() {
        page(RecordingShareUi(true, true), F.manualPlaylist.copy(tracks = emptyList(), trackCount = 0))
        screenshots.tap(PlaylistPageTags.More)
        assertEquals(0, screenshots.compose.onAllNodesWithTag("pl_share").fetchSemanticsNodes().size)
    }

    @Test fun likedSongsOffersItWithTheLikedId() {
        val share = RecordingShareUi(true, true)
        liked(share)
        screenshots.tap(PinToHomeTags.More)
        screenshots.compose.onNodeWithText("Share playlist").assertExists()
        screenshots.tap("liked_share")
        val t = share.opened.single()
        assertEquals("liked", t.id)
        assertEquals(42, t.trackCount)
        assertEquals("Liked Songs", t.title)
    }

    @Test fun likedDoesNotClaimTheLongestSongWhileMorePagesAreToLoad() {
        val share = RecordingShareUi(true, true)
        liked(share, hasMore = true)
        screenshots.tap(PinToHomeTags.More)
        screenshots.tap("liked_share")
        assertEquals(null, share.opened.single().longestSongMs)
    }
}
