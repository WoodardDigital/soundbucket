package com.woodarddigital.soundbucket.shares

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.woodarddigital.soundbucket.core.model.ShareLimits
import com.woodarddigital.soundbucket.core.player.PreviewState
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The share sheet drawn from state: what is on screen, what the buttons say to a screen reader, and what a tap does. */
class ShareSheetUiTest : ScreenshotTest() {
    private val c get() = screenshots.compose
    private val limits = ShareLimits(enabled = true)
    private val song = ShareTarget(ShareKind.Track, "t1", "Song Title", "The Band", 200_000)
    private val long = ShareTarget(ShareKind.Episode, "e1", "Long Episode", "The Show", 3_600_000)

    private fun sheet(target: ShareTarget = song, phase: SharePhase = SharePhase.Editing, loaded: Boolean = false, pos: Long? = null) =
        ShareSheetState(target, ShareRange.initial(target.durationMs, limits, target.kind, pos), loaded, phase = phase)

    private fun shown(sheet: ShareSheetState, offline: Boolean = false, actions: ShareSheetActions = ShareSheetActions()) {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1400)) { ShareSheetContent(sheet, 30, offline, actions) }
        c.mainClock.autoAdvance = true
        screenshots.settle()
    }

    @Test fun theSheetShowsTheItemTheTimesAndTheLength() {
        shown(sheet())
        assertTrue(c.onAllNodesWithText("Song Title").fetchSemanticsNodes().isNotEmpty())
        c.onNodeWithText("The Band").assertIsDisplayed()
        c.onNodeWithText("Start 0:00").assertIsDisplayed()
        c.onNodeWithText("End 0:30").assertIsDisplayed()
        c.onNodeWithText("30 seconds").assertIsDisplayed()
    }

    @Test fun everyNudgeButtonIsLabelledForTalkBack() {
        shown(sheet(pos = 100_000))
        for (handle in listOf("Start", "End")) {
            c.onNode(hasContentDescription("$handle earlier by 5 seconds")).assertIsDisplayed()
            c.onNode(hasContentDescription("$handle earlier by 1 second")).assertIsDisplayed()
            c.onNode(hasContentDescription("$handle later by 1 second")).assertIsDisplayed()
            c.onNode(hasContentDescription("$handle later by 5 seconds")).assertIsDisplayed()
        }
    }

    @Test fun theHandlesAnnounceTheirTime() {
        shown(sheet(pos = 100_000))
        c.onNode(hasContentDescription("Start of the clip") and hasStateDescription("1:40")).assertExists()
        c.onNode(hasContentDescription("End of the clip") and hasStateDescription("2:10")).assertExists()
    }

    @Test fun adjustingTheHandleFromAScreenReaderMovesIt() {
        val set = mutableListOf<Float>()
        shown(sheet(pos = 100_000), actions = ShareSheetActions(onDragStart = { set += it }, onDragEnd = { set += -it }))
        c.onNode(hasContentDescription("Start of the clip")).performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.SetProgress) { it(95_000f) }
        c.onNode(hasContentDescription("End of the clip")).performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.SetProgress) { it(120_000f) }
        assertEquals(listOf(95_000f, -120_000f), set)
    }

    @Test fun aNudgeThatCannotMoveIsDisabledAndOthersAreTapped() {
        val taps = mutableListOf<String>()
        shown(sheet(), actions = ShareSheetActions(onNudgeStart = { taps += "s$it" }, onNudgeEnd = { taps += "e$it" }))
        c.onNodeWithTag(ShareTags.nudge("start", -5_000)).assertIsNotEnabled()
        c.onNodeWithTag(ShareTags.nudge("start", 5_000)).assertIsEnabled().performClick()
        c.onNodeWithTag(ShareTags.nudge("end", -1_000)).performClick()
        assertEquals(listOf("s5000", "e-1000"), taps)
    }

    @Test fun aLongItemShowsTheOverviewBarAndTheWindow() {
        shown(sheet(long))
        c.onNodeWithTag(ShareTags.Overview).assertIsDisplayed()
        c.onNode(hasContentDescription("Visible part of the item")).assertExists()
        c.onNodeWithText("Showing 0:00 to 10:00 of 1:00:00").assertIsDisplayed()
    }

    @Test fun aShortItemHasNoOverviewBar() {
        shown(sheet(song))
        c.onNodeWithTag(ShareTags.Overview).assertDoesNotExist()
    }

    @Test fun startAtCurrentPositionOnlyShowsForTheLoadedItem() {
        shown(sheet(loaded = false))
        c.onNodeWithTag(ShareTags.StartHere).assertDoesNotExist()
    }

    @Test fun startAtCurrentPositionShowsForTheLoadedItem() {
        var taps = 0
        shown(sheet(loaded = true, pos = 50_000), actions = ShareSheetActions(onStartHere = { taps++ }))
        c.onNodeWithTag(ShareTags.StartHere).assertIsDisplayed().performClick()
        assertEquals(1, taps)
    }

    @Test fun offlineSaysSoAndDisablesCreate() {
        shown(sheet(), offline = true)
        c.onNodeWithText(ShareText.Offline).assertIsDisplayed()
        c.onNodeWithTag(ShareTags.Create).assertIsNotEnabled()
    }

    @Test fun createAndPreviewCallBack() {
        val calls = mutableListOf<String>()
        shown(sheet(), actions = ShareSheetActions(onCreate = { calls += "create" }, onPreview = { calls += "preview" }))
        c.onNodeWithTag(ShareTags.Preview).performScrollTo().performClick()
        c.onNodeWithTag(ShareTags.Create).performScrollTo().performClick()
        assertEquals(listOf("preview", "create"), calls)
    }

    @Test fun thePreviewButtonReflectsWhatIsPlaying() {
        shown(sheet().copy(preview = PreviewState.Playing))
        c.onNodeWithText("Stop preview").assertIsDisplayed()
    }

    @Test fun preparingShowsThePreparingWords() {
        shown(sheet(phase = SharePhase.Preparing))
        c.onNodeWithText("Preparing your clip…").assertIsDisplayed()
    }

    @Test fun aFailedClipShowsWhyAndOffersTryAgain() {
        var again = 0
        shown(sheet(phase = SharePhase.Failed).copy(error = ShareText.failure("too_large")), actions = ShareSheetActions(onRetry = { again++ }))
        c.onNodeWithText(ShareText.failure("too_large")).assertIsDisplayed()
        c.onNodeWithTag(ShareTags.Retry).performClick()
        assertEquals(1, again)
    }

    @Test fun anItemShorterThanTheMinimumCannotBeShared() {
        shown(sheet(ShareTarget(ShareKind.Track, "t", "Blip", "", 3_000)))
        c.onNodeWithText(ShareText.TooShortItem).assertIsDisplayed()
        c.onNodeWithTag(ShareTags.Create).assertDoesNotExist()
    }

    @Test fun checkingAndUnknownLengthsAreSaidInWords() {
        shown(sheet(long).copy(length = LengthState.Checking))
        c.onNodeWithText("Checking the length…").assertIsDisplayed()
        c.onNodeWithTag(ShareTags.Create).assertDoesNotExist()
    }

    @Test fun anUnknownLengthExplainsWhyItCannotBeClipped() {
        shown(sheet(long).copy(length = LengthState.Unknown))
        c.onNodeWithText("The length of this episode isn't known yet, so it can't be clipped").assertIsDisplayed()
    }
}
