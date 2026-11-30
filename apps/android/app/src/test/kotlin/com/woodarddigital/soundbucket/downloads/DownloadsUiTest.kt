package com.woodarddigital.soundbucket.downloads

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.core.download.DownloadStatus
import com.woodarddigital.soundbucket.core.download.RemoveFinished
import com.woodarddigital.soundbucket.downloads.DlFixtures as F
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadsUiTest : ScreenshotTest() {
    private val ui = FakeDownloadUi()
    private val c get() = screenshots.compose

    /** The test clock is frozen (spinners animate forever), so a click or a state change needs a settle to be seen. */
    private fun androidx.compose.ui.test.SemanticsNodeInteraction.tap() {
        performClick()
        screenshots.settle()
    }

    private fun shown(theme: ScreenshotTheme = ScreenshotTheme.Modern, content: @androidx.compose.runtime.Composable () -> Unit) {
        screenshots.show(theme) { content() }
        // Dialogs and menus open in their own windows, which only appear while the clock runs; nothing here animates forever.
        screenshots.compose.mainClock.autoAdvance = true
        screenshots.settle()
    }

    private fun showButton(kind: String = DownloadKind.ALBUM, canDownload: Boolean = true) =
        shown {
            CompositionLocalProvider(LocalDownloadUi provides ui) { DownloadButton(kind, "a1", canDownload, "Nocturnes") }
        }

    @Test fun theButtonIsHiddenWhenTheAccountCannotDownloadAndNothingIsOnThePhone() {
        showButton(canDownload = false)
        c.onNodeWithTag(DownloadTags.Button).assertDoesNotExist()
    }

    @Test fun anExistingDownloadStaysVisibleEvenWithoutCanDownload() {
        ui.set(DownloadKind.ALBUM, "a1", F.complete)
        showButton(canDownload = false)
        c.onNodeWithContentDescription("Remove download of Nocturnes").assertIsDisplayed()
    }

    @Test fun tappingTheIdleButtonStartsTheDownload() {
        showButton()
        c.onNodeWithContentDescription("Download Nocturnes").tap()
        assertEquals(listOf("start:album:a1"), ui.calls)
    }

    @Test fun aRunningDownloadCancelsOnTap() {
        ui.set(DownloadKind.ALBUM, "a1", F.downloading)
        showButton()
        c.onNodeWithContentDescription("Cancel download of Nocturnes").tap()
        assertEquals(listOf("cancel:album:a1"), ui.calls)
        ui.set(DownloadKind.ALBUM, "a1", F.queued)
        screenshots.settle()
        c.onNodeWithContentDescription("Cancel download of Nocturnes").assertIsDisplayed()
    }

    @Test fun aFailedDownloadRetriesAndAPausedOneResumes() {
        ui.set(DownloadKind.ALBUM, "a1", F.error)
        showButton()
        c.onNodeWithContentDescription("Retry download of Nocturnes").tap()
        ui.set(DownloadKind.ALBUM, "a1", F.paused)
        screenshots.settle()
        c.onNodeWithContentDescription("Resume download of Nocturnes").tap()
        assertEquals(listOf("retry:album:a1", "retry:album:a1"), ui.calls)
    }

    @Test fun anUnrecoverableFailureHasNoRetryAction() {
        ui.set(DownloadKind.EPISODE, "a1", F.unsupported)
        showButton(DownloadKind.EPISODE)
        c.onNodeWithContentDescription("Can't download Nocturnes").tap()
        assertTrue(ui.calls.isEmpty())
    }

    @Test fun removingAFinishedDownloadAsksFirst() {
        ui.set(DownloadKind.ALBUM, "a1", F.complete)
        showButton()
        c.onNodeWithContentDescription("Remove download of Nocturnes").tap()
        c.onNodeWithText("Remove download?").assertIsDisplayed()
        assertTrue(ui.calls.isEmpty())
        c.onNodeWithText("Cancel").tap()
        assertTrue(ui.calls.isEmpty())
        c.onNodeWithContentDescription("Remove download of Nocturnes").tap()
        c.onNodeWithText("Remove").tap()
        assertEquals(listOf("remove:album:a1"), ui.calls)
    }

    @Test fun theNoteFollowsTheState() {
        shown {
            CompositionLocalProvider(LocalDownloadUi provides ui) { DownloadNote(DownloadKind.ALBUM, "a1", "album", true) }
        }
        c.onNodeWithText(DownloadText.IDLE).assertIsDisplayed()
        ui.set(DownloadKind.ALBUM, "a1", F.stale)
        screenshots.settle()
        c.onNodeWithText("Album changed. Update to match.").assertIsDisplayed()
        c.onNodeWithText("Update download").tap()
        assertEquals(listOf("update:album:a1"), ui.calls)
    }

    private fun showBook(canDownload: Boolean = true) = shown(ScreenshotTheme.ClassicLight) {
        CompositionLocalProvider(LocalDownloadUi provides ui) { BookDownloadBlock("b1", "Emma", 482_000_000, canDownload) }
    }

    @Test fun theBookBlockOffersTheSizeAndStarts() {
        showBook()
        c.onNodeWithText("Download for offline · 482 MB").tap()
        assertEquals(listOf("start:book:b1"), ui.calls)
    }

    @Test fun theBookBlockIsHiddenWithoutPermissionOrADownload() {
        showBook(canDownload = false)
        c.onNodeWithTag(DownloadTags.BookBlock).assertDoesNotExist()
    }

    @Test fun aRunningBookShowsProgressAndCancel() {
        ui.set(DownloadKind.BOOK, "b1", F.downloading)
        showBook()
        c.onNodeWithText("Downloading 39% · 190 MB of 480 MB").assertIsDisplayed()
        c.onNodeWithText("Cancel").tap()
        assertEquals(listOf("cancel:book:b1"), ui.calls)
    }

    @Test fun aFailedBookRetriesWithTheErrorShown() {
        ui.set(DownloadKind.BOOK, "b1", F.error)
        showBook()
        c.onNodeWithText("Not enough space").assertIsDisplayed()
        c.onNodeWithText("Retry download").tap()
        assertEquals(listOf("retry:book:b1"), ui.calls)
    }

    @Test fun aFinishedBookShowsItsSizeAndRemovesAfterConfirming() {
        ui.set(DownloadKind.BOOK, "b1", F.complete)
        showBook()
        c.onNodeWithText("Downloaded · 480 MB on this device").assertIsDisplayed()
        c.onNodeWithText("Remove download").tap()
        c.onNodeWithText("Remove download?").assertIsDisplayed()
        c.onNode(androidx.compose.ui.test.hasText("Remove") and hasAnyAncestor(isDialog())).tap()
        assertEquals(listOf("remove:book:b1"), ui.calls)
    }

    @Test fun aStaleBookOffersUpdate() {
        ui.set(DownloadKind.BOOK, "b1", F.stale)
        showBook()
        c.onNodeWithText("Update download").tap()
        assertEquals(listOf("update:book:b1"), ui.calls)
    }

    // --- auto-download rules ---

    private fun showRule(kind: String, id: String = "p1") = shown {
        CompositionLocalProvider(LocalDownloadUi provides ui) { AutoRuleCard(kind, id, "Field Notes") }
    }

    @Test fun aPodcastRuleStartsOffAndLatestThreeCreatesIt() {
        showRule(AutoRuleKind.PODCAST)
        c.onNodeWithText("Delete played episodes").assertDoesNotExist()
        c.onNodeWithText("Latest 3").tap()
        assertEquals(listOf("setRule:podcast:p1:3:null"), ui.calls)
        assertEquals("Field Notes", ui.setRules.single().title)
    }

    @Test fun anExistingPodcastRuleShowsDeletePlayedAndChangesKeepingTheOtherSetting() {
        ui.setRule("podcast:p1", AutoRuleEntity("podcast:p1", AutoRuleKind.PODCAST, "p1", "Field Notes", 3, 7, 5))
        showRule(AutoRuleKind.PODCAST)
        c.onNodeWithText("Delete played episodes").assertIsDisplayed()
        c.onNodeWithText("30 days").tap()
        c.onNodeWithText("Latest 5").tap()
        assertEquals(listOf("setRule:podcast:p1:3:30", "setRule:podcast:p1:5:7"), ui.calls)
    }

    @Test fun turningAPodcastRuleOffClearsIt() {
        ui.setRule("podcast:p1", AutoRuleEntity("podcast:p1", AutoRuleKind.PODCAST, "p1", "Field Notes", 1, null, 5))
        showRule(AutoRuleKind.PODCAST)
        c.onNodeWithText("Off").tap()
        assertEquals(listOf("clearRule:podcast:p1"), ui.calls)
    }

    @Test fun theLikedRuleIsASwitch() {
        showRule(AutoRuleKind.LIKED, "liked")
        c.onNodeWithContentDescription("Keep downloaded").tap()
        assertEquals(listOf("setRule:liked:0:null"), ui.calls)
        ui.setRule("liked", AutoRuleEntity("liked", AutoRuleKind.LIKED, "liked", "Liked Songs", 0, null, 1))
        screenshots.settle()
        c.onNodeWithContentDescription("Keep downloaded").tap()
        assertEquals("clearRule:liked", ui.calls.last())
    }

    // --- the Downloads screen ---

    private val calls = mutableListOf<String>()
    private val actions = DownloadsActions(
        onBack = { calls += "back" },
        onOpen = { calls += "open:${it.id}" },
        onWifi = { calls += "wifi:$it" },
        onCharging = { calls += "charging:$it" },
        onCap = { calls += "cap:$it" },
        onRemoveFinished = { calls += "removeFinished:${it.key}" },
        onCancel = { calls += "cancel:$it" },
        onRetry = { calls += "retry:$it" },
        onRemove = { calls += "remove:$it" },
        onUpdate = { calls += "update:$it" },
        onRemoveAll = { calls += "removeAll" },
        onClearRule = { calls += "clearRule:$it" },
    )

    private fun showScreen(state: DownloadsUiState) {
        screenshots.show(ScreenshotTheme.Modern, com.woodarddigital.soundbucket.screenshot.ScreenSize.phoneTall(2600)) { DownloadsContent(state, actions) }
        screenshots.compose.mainClock.autoAdvance = true
        screenshots.settle()
    }

    @Test fun theScreenShowsEverySectionWithSizes() {
        showScreen(F.sampleState)
        listOf("Downloading", "Audiobooks", "Albums", "Playlists", "Podcast episodes", "Auto-download rules").forEach {
            c.onNodeWithText(it).assertIsDisplayed()
        }
        c.onNodeWithText("2.1 GB on this phone").assertIsDisplayed()
        c.onNodeWithText("of 5.0 GB limit").assertIsDisplayed()
        c.onAllNodesWithText("Pride and Prejudice").onFirst().assertIsDisplayed()
        c.onNodeWithText("No longer on the server").assertIsDisplayed()
        c.onNodeWithText("Album changed. Update to match.").assertIsDisplayed()
        c.onNodeWithText("Audio can't be extracted. Stream it instead.").assertIsDisplayed()
    }

    @Test fun anEmptyScreenSaysHowToDownload() {
        showScreen(F.emptyState)
        c.onNodeWithTag(DownloadsTags.Empty).assertIsDisplayed()
        c.onNodeWithTag(DownloadsTags.RemoveAll).assertDoesNotExist()
    }

    @Test fun rowsOpenTheirItem() {
        showScreen(F.sampleState)
        c.onAllNodesWithText("Nocturnes").onFirst().tap()
        assertEquals(listOf("open:album:a1"), calls)
    }

    @Test fun runningRowsCancelAndFailedRowsRetryOrRemove() {
        showScreen(F.sampleState)
        c.onNodeWithContentDescription("Cancel download of Dracula").tap()
        c.onNodeWithText("Retry").tap()
        c.onNodeWithContentDescription("Remove Goldberg Variations").tap()
        c.onNode(androidx.compose.ui.test.hasText("Remove") and hasAnyAncestor(isDialog())).tap()
        assertEquals(listOf("cancel:book:b9", "retry:album:a9", "remove:album:a9"), calls)
    }

    @Test fun anUnrecoverableFailureOffersNoRetry() {
        showScreen(F.sampleState.copy(active = F.sampleState.active.filter { it.id == "episode:e9" }))
        c.onNodeWithText("Retry").assertDoesNotExist()
        c.onNodeWithContentDescription("Remove How bridges fail").assertIsDisplayed()
    }

    @Test fun staleRowsUpdateAndFinishedRowsRemoveAfterConfirming() {
        showScreen(F.sampleState)
        c.onNodeWithText("Update").tap()
        c.onNodeWithContentDescription("Remove Nocturnes").tap()
        c.onNodeWithText("Remove download?").assertIsDisplayed()
        c.onNode(androidx.compose.ui.test.hasText("Remove") and hasAnyAncestor(isDialog())).tap()
        assertEquals(listOf("update:album:a2", "remove:album:a1"), calls)
    }

    @Test fun removeAllAsksAndThenRemoves() {
        showScreen(F.sampleState)
        c.onNodeWithTag(DownloadsTags.RemoveAll).performScrollTo().tap()
        c.onNodeWithText("Remove all downloads?").assertIsDisplayed()
        c.onNodeWithText("Keep them").tap()
        assertTrue(calls.isEmpty())
        c.onNodeWithTag(DownloadsTags.RemoveAll).tap()
        c.onNodeWithText("Remove all").tap()
        assertEquals(listOf("removeAll"), calls)
    }

    @Test fun theSettingsReachTheirHandlers() {
        showScreen(F.sampleState)
        c.onNodeWithContentDescription("Download over Wi-Fi only").tap()
        c.onNodeWithContentDescription("Auto-download only while charging").tap()
        c.onNodeWithContentDescription("Storage limit: 5 GB").tap()
        c.onNodeWithText("10 GB").tap()
        c.onNodeWithContentDescription("Remove finished podcast episodes: ${RemoveFinished.WEEK.label}").tap()
        c.onNodeWithText("Right away").tap()
        assertEquals(listOf("wifi:false", "charging:false", "cap:10000000000", "removeFinished:now"), calls)
    }

    @Test fun rulesCanBeTurnedOffFromTheList() {
        showScreen(F.sampleState)
        c.onNodeWithContentDescription("Turn off the rule for Field Notes").tap()
        assertEquals(listOf("clearRule:podcast:p1"), calls)
        c.onNodeWithText("Newest 3 unplayed · delete played after 7 days").assertIsDisplayed()
    }

    @Test fun theExternalStorageSwitchShowsOnlyWhenAvailable() {
        showScreen(F.sampleState)
        c.onNodeWithText("Use external storage").assertDoesNotExist()
    }

    @Test fun externalStorageIsOfferedWhenThePhoneHasIt() {
        showScreen(F.sampleState.copy(externalAvailable = true))
        c.onNodeWithText("Use external storage").assertIsDisplayed()
    }

    @Test fun theLoadingStateShowsASpinnerNotTheEmptyText() {
        showScreen(DownloadsUiState(loaded = false))
        c.onNodeWithTag(DownloadsTags.Empty).assertDoesNotExist()
    }
}
