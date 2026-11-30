package com.woodarddigital.soundbucket.music

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.woodarddigital.soundbucket.screenshot.flush
import com.woodarddigital.soundbucket.screenshot.tap
import com.woodarddigital.soundbucket.screenshot.typeInto
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.player.LocalPlayerUi
import com.woodarddigital.soundbucket.player.PlayerUi
import com.woodarddigital.soundbucket.player.RecordingPlayerClient
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import com.woodarddigital.soundbucket.music.MusicFixtures as F

/** The song row, its menu and the add-to-playlist sheet, driven through a fake [LibraryUi] and a recording player. */
class TrackMenuTest : ScreenshotTest() {
    private val track: TrackSummary = F.songs[1]
    private val client = RecordingPlayerClient()
    private val navigated = mutableListOf<String>()

    private fun show(ui: LibraryUi, content: @androidx.compose.runtime.Composable () -> Unit) {
        screenshots.show(ScreenshotTheme.Modern) {
            CompositionLocalProvider(
                LocalLibraryUi provides ui,
                LocalPlayerUi provides PlayerUi(client) {},
                LocalMusicNav provides MusicNav(onAlbum = { navigated += "album:$it" }, onArtist = { navigated += "artist:$it" }),
            ) { content() }
        }
    }

    @Test fun theHeartTogglesTheLikeThroughTheWriter() {
        val ui = FakeLibraryUi()
        show(ui) { MusicTrackRow(track, liked = null, onClick = {}) }
        screenshots.compose.onNodeWithContentDescription("Like").performClick()
        assertEquals(listOf("like:t2:true"), ui.writer.calls)
    }

    @Test fun aLikedSongShowsAFilledHeartThatUnlikes() {
        val ui = FakeLibraryUi(liked = setOf("t2"))
        show(ui) { MusicTrackRow(track, liked = null, onClick = {}) }
        screenshots.compose.onNodeWithContentDescription("Liked").performClick()
        assertEquals(listOf("like:t2:false"), ui.writer.calls)
    }

    @Test fun theMenuQueuesPlaysNextAndNavigates() {
        val ui = FakeLibraryUi()
        show(ui) { MenuEntries(trackMenuEntries(track, liked = false, onAddToPlaylist = {})) }
        listOf("menu_play_next", "menu_queue", "menu_like", "menu_radio", "menu_album", "menu_artist").forEach { screenshots.tap(it) }
        assertEquals(listOf("playNext:t2", "addToQueue:t2", "radio:track:t2"), client.calls.filter { it.startsWith("playNext") || it.startsWith("addToQueue") || it.startsWith("radio") })
        assertEquals(listOf("like:t2:true"), ui.writer.calls)
        assertEquals(listOf("album:${track.albumId}", "artist:${track.albumArtist.id}"), navigated)
        assertTrue(ui.said.containsAll(listOf("Playing next", "Added to queue")))
    }

    @Test fun offlineRadioIsDisabledAndSaysWhy() {
        show(FakeLibraryUi(offline = true)) { MenuEntries(trackMenuEntries(track, liked = false, onAddToPlaylist = {})) }
        screenshots.compose.onNodeWithTag("menu_radio").assertIsNotEnabled()
        screenshots.compose.onNodeWithText(RADIO_OFFLINE_HINT).assertIsDisplayed()
    }

    @Test fun likedSongsOfferToRemoveTheLike() {
        show(FakeLibraryUi()) { MenuEntries(trackMenuEntries(track, liked = true, onAddToPlaylist = {})) }
        screenshots.compose.onNodeWithText("Remove from Liked Songs").assertIsDisplayed()
    }

    @Test fun aPlaylistMenuStartsWithRemoveAndMoveAndRelabelsAdd() {
        var removed = 0
        var up = 0
        show(FakeLibraryUi()) {
            MenuEntries(trackMenuEntries(track, false, {}, PlaylistRowActions(onRemove = { removed++ }, onMoveUp = null, onMoveDown = { up++ })))
        }
        val c = screenshots.compose
        c.onNodeWithText("Add to another playlist").assertIsDisplayed()
        c.onNodeWithTag("menu_up").assertIsNotEnabled()
        screenshots.tap("menu_down")
        screenshots.tap("menu_remove")
        assertEquals(listOf(1, 1), listOf(up, removed))
    }

    @Test fun downloadIsOfferedWhereTheAccountMayDownload() {
        show(FakeLibraryUi()) { MenuEntries(trackMenuEntries(track.copy(canDownload = true), false, {})) }
        screenshots.compose.onNodeWithTag("menu_download").assertIsDisplayed()
    }

    @Test fun downloadIsHiddenWhereTheAccountMayNot() {
        show(FakeLibraryUi()) { MenuEntries(trackMenuEntries(track, false, {})) }
        screenshots.compose.onNodeWithTag("menu_download").assertDoesNotExist()
    }

    // --- add to playlist ---

    private val gym = PlaylistSummary("p1", "Gym", trackCount = 12)
    private val chill = PlaylistSummary("p2", "Chill", trackCount = 1)
    private val smart = PlaylistSummary("p3", "Smart mix", kind = "smart")

    @Test fun addingToAPlaylistSendsThatSongOnlyAndSkipsSmartAndLiked() {
        val ui = FakeLibraryUi(playlists = listOf(gym, chill, smart, PlaylistSummary("liked", "Liked Songs", kind = "liked")))
        var done = 0
        show(ui) { AddToPlaylistContent(AddTarget.Track(track), onDone = { done++ }) }
        val c = screenshots.compose
        c.onNodeWithText("Smart mix").assertDoesNotExist()
        c.onNodeWithText("Liked Songs").assertDoesNotExist()
        screenshots.tap(AddToPlaylistTags.row("p1"))
        assertEquals(listOf("add:p1:t2:"), ui.writer.calls)
        assertEquals(1, done)
        assertEquals(listOf("Added to Gym"), ui.said)
    }

    @Test fun aPlaylistThatAlreadyHasTheSongCannotBePickedAgain() {
        val ui = FakeLibraryUi(playlists = listOf(gym, chill), containing = setOf("p2"))
        show(ui) { AddToPlaylistContent(AddTarget.Track(track), onDone = {}) }
        screenshots.compose.onNodeWithText("Already added").assertIsDisplayed()
        screenshots.tap(AddToPlaylistTags.row("p2"))
        assertTrue(ui.writer.calls.isEmpty())
    }

    @Test fun anAlbumIsAddedByItsId() {
        val ui = FakeLibraryUi(playlists = listOf(gym))
        show(ui) { AddToPlaylistContent(AddTarget.Album("al1", "Night Bus"), onDone = {}) }
        screenshots.tap(AddToPlaylistTags.row("p1"))
        assertEquals(listOf("add:p1::al1"), ui.writer.calls)
    }

    @Test fun aNewPlaylistIsCreatedWithTheSongsAndATakenNameIsRefused() {
        val ui = FakeLibraryUi(playlists = listOf(gym), writer = RecordingWriter(takenNames = setOf("Gym")))
        var done = 0
        show(ui) { AddToPlaylistContent(AddTarget.Tracks(listOf("t1", "t2"), "2 songs from the queue"), onDone = { done++ }) }
        val c = screenshots.compose
        c.onNodeWithText("2 songs from the queue").assertIsDisplayed()
        screenshots.tap(AddToPlaylistTags.New)
        screenshots.typeInto(AddToPlaylistTags.Name, "gym")
        screenshots.tap(AddToPlaylistTags.Create)
        c.onNodeWithText("You already have a playlist with that name.").assertIsDisplayed()
        assertEquals(0, done)
        screenshots.typeInto(AddToPlaylistTags.Name, "2")
        screenshots.tap(AddToPlaylistTags.Create)
        assertEquals(listOf("create:gym2:t1,t2:"), ui.writer.calls)
        assertEquals(1, done)
    }
}
