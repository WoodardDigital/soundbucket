package com.woodarddigital.soundbucket.music

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import com.woodarddigital.soundbucket.core.data.SmartRuleDraft
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.SmartPreviewResponse
import com.woodarddigital.soundbucket.core.model.SmartRules
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import com.woodarddigital.soundbucket.player.LocalPlayerUi
import com.woodarddigital.soundbucket.player.MusicExtras
import com.woodarddigital.soundbucket.player.MusicPlayerContent
import com.woodarddigital.soundbucket.player.PlayerFixtures
import com.woodarddigital.soundbucket.player.PlayerUi
import com.woodarddigital.soundbucket.player.RecordingPlayerClient
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Test
import com.woodarddigital.soundbucket.music.MusicFixtures as F

/** Pictures of the A4 music writes: the song menu, add to playlist, cover picker, smart rules, hearts in the player. */
class LibraryScreenshotTest : ScreenshotTest() {
    private val phoneTall = ScreenSize.phoneTall(1100)
    private val playlists = listOf(
        PlaylistSummary("p1", "Late night drive", trackCount = 12, kind = "manual"),
        PlaylistSummary("p2", "Gym", trackCount = 31, kind = "manual"),
        PlaylistSummary("p3", "Sunday morning", trackCount = 1, kind = "manual"),
        PlaylistSummary("p4", "Forgotten favourites", trackCount = 40, kind = "smart"),
    )

    /** A sheet's content on the sheet colour (the window itself is not drawn in these pictures). */
    @Composable
    private fun Sheet(ui: LibraryUi, content: @Composable () -> Unit) {
        CompositionLocalProvider(LocalLibraryUi provides ui, LocalPlayerUi provides PlayerUi(RecordingPlayerClient()) {}) {
            Box(Modifier.fillMaxWidth().background(SbTheme.colors.surface2)) { content() }
        }
    }

    @Test fun trackMenu() = screenshots.assertScreen("track_menu", size = ScreenSize.phoneTall(700)) {
        Sheet(FakeLibraryUi(liked = setOf("t2"))) { MenuEntries(trackMenuEntries(F.songs[1].copy(canDownload = true), liked = true, onAddToPlaylist = {})) }
    }

    @Test fun trackMenuOnAPlaylistOffline() = screenshots.assertScreen(
        "track_menu_playlist_offline", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight), size = ScreenSize.phoneTall(800),
    ) {
        Sheet(FakeLibraryUi(offline = true)) {
            MenuEntries(trackMenuEntries(F.songs[0], liked = false, onAddToPlaylist = {}, playlist = PlaylistRowActions({}, onMoveUp = null, onMoveDown = {})))
        }
    }

    @Test fun addToPlaylist() = screenshots.assertScreen("add_to_playlist", size = ScreenSize.phoneTall(520)) {
        Sheet(FakeLibraryUi(playlists = playlists, containing = setOf("p2"))) { AddToPlaylistContent(AddTarget.Track(F.songs[1]), onDone = {}) }
    }

    @Test fun addToPlaylistNew() = screenshots.assertScreen("add_to_playlist_new", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight), size = ScreenSize.phoneTall(380)) {
        Sheet(FakeLibraryUi(playlists = playlists)) { AddToPlaylistContent(AddTarget.Tracks(listOf("t1", "t2", "t3"), "3 songs from the queue"), onDone = {}, startCreating = true) }
    }

    @Test fun coverSheet() = screenshots.assertScreen("playlist_cover_sheet", size = ScreenSize.phoneTall(760)) {
        Sheet(FakeLibraryUi()) { PlaylistCoverContent("p1", "al1", F.songs, onDone = {}) }
    }

    private fun draft(): SmartRuleDraft.EditorDraft = SmartRuleDraft.applyTemplate(SmartRuleDraft.newDraft(), SmartRuleDraft.TEMPLATES[4])

    @Test fun smartSheetNew() = screenshots.assertScreen("smart_playlist_new", size = ScreenSize.phoneTall(1500)) {
        Sheet(FakeLibraryUi()) {
            SmartPlaylistContent(
                null, onSaved = {}, initialDraft = draft(),
                initialPreview = PreviewState.Ready(SmartPreviewResponse(23, F.songs)),
            )
        }
    }

    @Test fun smartSheetEdit() {
        val text = checkNotNull(javaClass.classLoader!!.getResourceAsStream("smart/edit-rules.json")).readBytes().decodeToString()
        val rules = SoundBucketJson.decodeFromString(SmartRules.serializer(), text)
        screenshots.assertScreen("smart_playlist_edit", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight), size = ScreenSize.phoneTall(2100)) {
            Sheet(FakeLibraryUi(musicLibraries = F.musicLibraries)) {
                SmartPlaylistContent(
                    SmartPlaylistTarget("p4", "Forgotten favourites", rules), onSaved = {},
                    initialPreview = PreviewState.Ready(SmartPreviewResponse(0, emptyList())),
                )
            }
        }
    }

    @Test fun musicPlayerWithLikeAndAddToPlaylist() = screenshots.assertScreen("player_music_liked") {
        CompositionLocalProvider(LocalLibraryUi provides FakeLibraryUi(liked = setOf("t1"))) {
            MusicPlayerContent(PlayerFixtures.music, 72_000, RecordingPlayerClient(), onCollapse = {}, extras = MusicExtras())
        }
    }
}
