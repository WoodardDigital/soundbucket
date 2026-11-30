package com.woodarddigital.soundbucket.music

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.woodarddigital.soundbucket.screenshot.flush
import com.woodarddigital.soundbucket.screenshot.replaceIn
import com.woodarddigital.soundbucket.screenshot.tap
import com.woodarddigital.soundbucket.screenshot.tapText
import com.woodarddigital.soundbucket.screenshot.typeInto
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import com.woodarddigital.soundbucket.core.data.Online
import com.woodarddigital.soundbucket.core.data.SmartRuleDraft
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.SmartPreviewResponse
import com.woodarddigital.soundbucket.player.LocalPlayerUi
import com.woodarddigital.soundbucket.player.PlayerUi
import com.woodarddigital.soundbucket.player.RecordingPlayerClient
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import com.woodarddigital.soundbucket.music.MusicFixtures as F

/** The playlist page's editing, the cover picker and the smart rules editor, through a fake [LibraryUi]. */
class PlaylistUiTest : ScreenshotTest() {
    private val client = RecordingPlayerClient()

    private fun show(ui: LibraryUi, content: @androidx.compose.runtime.Composable () -> Unit) {
        screenshots.show(ScreenshotTheme.Modern, com.woodarddigital.soundbucket.screenshot.ScreenSize.phoneTall(1700)) {
            CompositionLocalProvider(LocalLibraryUi provides ui, LocalPlayerUi provides PlayerUi(client) {}) { content() }
        }
    }

    private fun page(ui: LibraryUi, playlist: com.woodarddigital.soundbucket.core.model.PlaylistDetail = F.manualPlaylist) {
        show(ui) { PlaylistContent(PlaylistUiState(DetailState.Ready(playlist)), {}, {}, {}, {}) }
        screenshots.flush()
    }

    // --- the page ---

    @Test fun aManualPlaylistShowsADragHandlePerSong() {
        page(FakeLibraryUi())
        assertEquals(F.songs.size, screenshots.compose.onAllNodesWithTag(PlaylistPageTags.Handle, useUnmergedTree = true).fetchSemanticsNodes().size)
    }

    @Test fun aSmartPlaylistCannotBeEditedSongBySong() {
        page(FakeLibraryUi(), F.smartPlaylist)
        assertEquals(0, screenshots.compose.onAllNodesWithTag(PlaylistPageTags.Handle, useUnmergedTree = true).fetchSemanticsNodes().size)
        screenshots.compose.onNodeWithTag(PlaylistPageTags.More).assertIsDisplayed()
    }

    @Test fun theDownloadedListCannotBeEditedAtAll() {
        page(FakeLibraryUi(), F.manualPlaylist.copy(id = DOWNLOADED_PLAYLIST_ID, kind = DOWNLOADED_PLAYLIST_ID))
        assertEquals(0, screenshots.compose.onAllNodesWithTag(PlaylistPageTags.Handle, useUnmergedTree = true).fetchSemanticsNodes().size)
        screenshots.compose.onNodeWithTag(PlaylistPageTags.More).assertDoesNotExist()
    }

    @Test fun draggingASongDownSavesTheNewOrderWhenYouLetGo() {
        val ui = FakeLibraryUi()
        page(ui)
        screenshots.compose.onAllNodesWithTag(PlaylistPageTags.Handle, useUnmergedTree = true)[0].performTouchInput { swipeDown(startY = centerY, endY = centerY + 230f, durationMillis = 400) }
        screenshots.flush()
        val order = ui.writer.calls.single { it.startsWith("order:p1:") }.removePrefix("order:p1:").split(",")
        assertEquals(F.songs.size, order.size)
        assertTrue("the first song moved down: $order", order[0] != "t1")
    }

    @Test fun moveDownFromTheRowMenuSavesAnOrderWithTheTwoSwapped() {
        val ui = FakeLibraryUi()
        page(ui)
        screenshots.compose.onNodeWithContentDescription("More options for ${F.songs[0].title}").performClick()
        screenshots.flush()
        screenshots.tap("menu_down")
        assertEquals(listOf("order:p1:t2,t1,t3,t4,t5,t6"), ui.writer.calls)
    }

    @Test fun removingASongQueuesTheRemoveAndOffersUndo() {
        val ui = FakeLibraryUi()
        page(ui)
        screenshots.compose.onNodeWithContentDescription("More options for ${F.songs[2].title}").performClick()
        screenshots.flush()
        screenshots.tap("menu_remove")
        assertEquals(listOf("remove:p1:t3"), ui.writer.calls)
        screenshots.compose.onNodeWithText("Removed ${F.songs[2].title}").assertIsDisplayed()
        screenshots.tapText(PlaylistPageTags.Undo)
        assertEquals(listOf("remove:p1:t3", "add:p1:t3:"), ui.writer.calls)
    }

    @Test fun renameAndDeleteGoThroughTheWriter() {
        val ui = FakeLibraryUi(writer = RecordingWriter(takenNames = setOf("Gym")))
        page(ui)
        val c = screenshots.compose
        screenshots.tap(PlaylistPageTags.More)
        screenshots.tap("pl_rename")
        screenshots.replaceIn(PlaylistTags.Name, "Road songs")
        screenshots.tap(PlaylistTags.Save)
        assertEquals(listOf("rename:p1:Road songs"), ui.writer.calls)
        screenshots.tap(PlaylistPageTags.More)
        screenshots.tap("pl_delete")
        c.onNodeWithText("\"Late night drive\" will be deleted. The songs stay in your library.").assertIsDisplayed()
        screenshots.tap("delete_confirm")
        assertEquals("delete:p1", ui.writer.calls.last())
    }

    @Test fun aSmartPlaylistMenuAddsRulesReshuffleAndSaveAsPlaylist() {
        val rules = com.woodarddigital.soundbucket.core.model.SmartRules(
            "all", listOf(com.woodarddigital.soundbucket.core.model.SmartRule("plays", "gt", kotlinx.serialization.json.JsonPrimitive(4))),
            com.woodarddigital.soundbucket.core.model.SmartSort("random", "asc"), 100,
        )
        val json = com.woodarddigital.soundbucket.core.network.SoundBucketJson.encodeToJsonElement(com.woodarddigital.soundbucket.core.model.SmartRules.serializer(), rules) as kotlinx.serialization.json.JsonObject
        val ui = FakeLibraryUi()
        page(ui, F.smartPlaylist.copy(rules = json))
        val c = screenshots.compose
        screenshots.tap(PlaylistPageTags.More)
        c.onNodeWithText("Edit rules").assertExists()
        screenshots.tap("pl_reshuffle", frames = 2)
        assertEquals(listOf("reshuffle:p2"), ui.onlineFake.calls)
        assertEquals(listOf("Reshuffled"), ui.said)
    }

    // --- cover ---

    @Test fun theCoverPickerOffersThePlaylistsAlbumsFirstAndSearchesAnyAlbum() {
        val ui = FakeLibraryUi()
        ui.onlineFake.albums = Online.Ok(listOf(F.albums[5]))
        var done = 0
        show(ui) { PlaylistCoverContent("p1", "al1", F.songs, onDone = { done++ }) }
        val c = screenshots.compose
        c.onNodeWithText("From this playlist").assertIsDisplayed()
        c.onNodeWithTag(PlaylistTags.CoverDefault).assertIsDisplayed()
        screenshots.typeInto(PlaylistTags.CoverSearch, "slow", frames = 3)
        assertEquals(listOf("albums:slow"), ui.onlineFake.calls)
        screenshots.tap(PlaylistTags.cover("al6"))
        assertEquals(listOf("cover:p1:al6"), ui.writer.calls)
        assertEquals(1, done)
        screenshots.tap(PlaylistTags.CoverDefault)
        assertEquals("cover:p1:null", ui.writer.calls.last())
    }

    @Test fun coverCandidatesAreDistinctAlbumsWithArtInPlaylistOrder() {
        val tracks = listOf(F.songs[0], F.songs[1], F.songs[2].copy(coverHash = null), F.songs[3])
        assertEquals(listOf("al1", "al3"), coverCandidates(tracks).map(AlbumSummary::id))
    }

    // --- smart rules ---

    @Test fun theEditorStartsFromATemplateAndPreviewsLive() {
        val ui = FakeLibraryUi(musicLibraries = listOf(MeLibrary("lib-1", "Main", "music", "listener")))
        ui.onlineFake.preview = Online.Ok(SmartPreviewResponse(8, F.songs))
        var saved: String? = "none"
        show(ui) { SmartPlaylistContent(null, onSaved = { saved = it }) }
        val c = screenshots.compose
        c.onNodeWithText("Finish the rules to see a preview.").assertIsDisplayed()
        screenshots.tap(SmartTags.template("most-played"), frames = 3)
        assertEquals(listOf("preview:1"), ui.onlineFake.calls)
        c.onNodeWithText("8 songs match").assertIsDisplayed()
        c.onNodeWithText("and 3 more").assertIsDisplayed()
        screenshots.tap(SmartTags.Save)
        assertEquals(listOf("createSmart:Most played:1"), ui.writer.calls)
        assertEquals("local-2", saved)
    }

    @Test fun anInvalidRuleBlocksSavingAndNamesTheProblem() {
        val ui = FakeLibraryUi()
        show(ui) { SmartPlaylistContent(null, onSaved = {}) }
        val c = screenshots.compose
        screenshots.typeInto(SmartTags.Name, "Mine")
        screenshots.tap(SmartTags.Save)
        c.onNodeWithText("Enter a value.").assertIsDisplayed()
        assertTrue(ui.writer.calls.isEmpty())
        screenshots.typeInto(SmartTags.ruleValue(0), "rock")
        screenshots.tap(SmartTags.Save)
        assertEquals(listOf("createSmart:Mine:1"), ui.writer.calls)
    }

    @Test fun editingSavedRulesPrefillsThemAndUpdatesTheSamePlaylist() {
        val rules = SmartRuleDraft.checkDraft(
            SmartRuleDraft.newDraft().copy(name = "x", rules = listOf(SmartRuleDraft.newRule("genre", "is", text = "Jazz"))),
        ).rules!!
        val ui = FakeLibraryUi()
        show(ui) { SmartPlaylistContent(SmartPlaylistTarget("p2", "Jazz mix", rules), onSaved = {}) }
        val c = screenshots.compose
        c.onNodeWithText("Edit rules").assertExists()
        screenshots.tap(SmartTags.Save)
        assertEquals(listOf("updateSmart:p2:Jazz mix:1"), ui.writer.calls)
    }

    @Test fun aFailedPreviewIsShownInPlainWords() {
        val ui = FakeLibraryUi()
        ui.onlineFake.preview = Online.Failed(429, "rate_limited", "x", 30)
        show(ui) { SmartPlaylistContent(null, onSaved = {}) }
        val c = screenshots.compose
        screenshots.tap(SmartTags.template("never-played"), frames = 3)
        c.onNodeWithText("Too many tries. Wait a moment.").assertIsDisplayed()
    }
}
