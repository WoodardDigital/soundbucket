package com.woodarddigital.soundbucket.shares

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.woodarddigital.soundbucket.core.model.ShareLimits
import com.woodarddigital.soundbucket.core.model.ShareOut
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The playlist confirm sheet and a playlist's row in My shares, drawn from state. */
class SharePlaylistUiTest : ScreenshotTest() {
    private val c get() = screenshots.compose
    private val limits = ShareLimits(enabled = true, maxPlaylistTracks = 200)
    private val target = ShareTarget(ShareKind.Playlist, "pl1", "Road trip", "12 songs", 0, trackCount = 12)

    private fun sheet(phase: SharePhase = SharePhase.Editing, result: ShareOut? = null) = ShareSheetState(
        target, ShareRange.initial(0, limits, ShareKind.Playlist), false, phase = phase, result = result,
        confirmText = ShareText.playlistConfirm(12, 30, 60_000, null),
    )

    private fun shown(sheet: ShareSheetState, offline: Boolean = false, actions: ShareSheetActions = ShareSheetActions()) {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1400)) { ShareSheetContent(sheet, 30, offline, actions) }
        c.mainClock.autoAdvance = true
        screenshots.settle()
    }

    @Test fun theConfirmSheetHasWordsAndCreateButNoPicker() {
        val calls = mutableListOf<String>()
        shown(sheet(), actions = ShareSheetActions(onCreate = { calls += "create" }))
        c.onNodeWithText("Share a playlist").assertIsDisplayed()
        c.onNodeWithTag(ShareTags.PlaylistConfirm).assertIsDisplayed()
        c.onNodeWithText("Each song plays for up to 60 seconds.", substring = true).assertIsDisplayed()
        assertTrue(c.onAllNodesWithText("Preview").fetchSemanticsNodes().isEmpty())
        assertTrue(c.onAllNodesWithText("Start 0:00", substring = true).fetchSemanticsNodes().isEmpty())
        c.onNodeWithTag(ShareTags.Create).performScrollTo().performClick()
        assertEquals(listOf("create"), calls)
    }

    @Test fun offlineDisablesCreate() {
        shown(sheet(), offline = true)
        c.onNodeWithText(ShareText.Offline).assertIsDisplayed()
        c.onNodeWithTag(ShareTags.Create).assertIsNotEnabled()
    }

    @Test fun myListShowsAPlaylistLinkWithItsSongCount() {
        val playlist = ShareOut("p1", "playlist", "pl1", "Road trip", "12 songs", 0, 720_000, 1, 2, "ready", null, "https://sb.example.com/s/tok", "/s/tok", trackCount = 12)
        val clip = ShareOut("s1", "track", "t1", "Clip title", "Band", 10_000, 40_000, 1, 2, "ready", null, "https://sb.example.com/s/t2", "/s/t2")
        val odd = ShareOut("s2", "future_kind", "x", "Mystery", null, 0, 60_000, 1, 2, "ready", null, "https://sb.example.com/s/t3", "/s/t3")
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1400)) {
            MySharesContent(MySharesState(loading = false, shares = listOf(playlist, clip, odd)), {}, {}, {}, {})
        }
        c.mainClock.autoAdvance = true
        screenshots.settle()
        c.onNodeWithText("Playlist").assertIsDisplayed()
        c.onNodeWithText("12 songs").assertIsDisplayed()
        assertEquals(1, c.onAllNodesWithText("12 songs").fetchSemanticsNodes().size)
        c.onNodeWithText("Song").assertIsDisplayed()
        c.onNodeWithText("0:10 to 0:40 · 30 seconds").assertIsDisplayed()
        c.onNodeWithText("Link").assertIsDisplayed()
        assertTrue(c.onAllNodesWithText("Audiobook").fetchSemanticsNodes().isEmpty())
    }
}
