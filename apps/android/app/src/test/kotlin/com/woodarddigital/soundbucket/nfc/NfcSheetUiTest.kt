package com.woodarddigital.soundbucket.nfc

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.woodarddigital.soundbucket.core.player.PlayerState
import com.woodarddigital.soundbucket.core.player.RepeatChoice
import com.woodarddigital.soundbucket.music.FakeLibraryUi
import com.woodarddigital.soundbucket.music.LocalLibraryUi
import com.woodarddigital.soundbucket.music.MenuEntries
import com.woodarddigital.soundbucket.music.MusicFixtures as F
import com.woodarddigital.soundbucket.music.trackMenuEntries
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The write sheet drawn from state, and the menu row that opens it. */
class NfcSheetUiTest : ScreenshotTest() {
    private val c get() = screenshots.compose
    private val song = NfcTarget(TagKind.Track, "t1", "Song Title", "The Band", "al1")
    private val album = NfcTarget(TagKind.Album, "al1", "Album Title", "The Band", "al1")
    private val book = NfcTarget(TagKind.Book, "b1", "Book Title", "An Author", "b1")

    private fun shown(sheet: NfcSheetState, nfcOn: Boolean = true, actions: NfcSheetActions = NfcSheetActions()) {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1000)) { NfcSheetContent(sheet, nfcOn, actions) }
        c.mainClock.autoAdvance = true
        screenshots.settle()
    }

    @Test fun `a song shows its title, the repeat switch and the waiting words`() {
        shown(NfcSheetState(song))
        assertTrue(c.onAllNodesWithText("Song Title").fetchSemanticsNodes().isNotEmpty())
        c.onNodeWithText("The Band").assertIsDisplayed()
        c.onNodeWithText("Repeat this song").assertIsDisplayed()
        c.onNodeWithText(NfcText.HoldTag).assertIsDisplayed()
        c.onNodeWithText("Shuffle").assertDoesNotExist()
    }

    @Test fun `a song's switch changes repeat between one and off`() {
        val chosen = mutableListOf<RepeatChoice>()
        shown(NfcSheetState(song), actions = NfcSheetActions(onRepeat = { chosen += it }))
        c.onNode(hasContentDescription("Repeat this song")).performClick()
        assertEquals(listOf(RepeatChoice.One), chosen)
    }

    @Test fun `an album has repeat off, all and one and a shuffle switch`() {
        val repeats = mutableListOf<RepeatChoice>()
        val shuffles = mutableListOf<Boolean>()
        shown(NfcSheetState(album), actions = NfcSheetActions(onRepeat = { repeats += it }, onShuffle = { shuffles += it }))
        for (label in listOf("Off", "All", "One")) c.onNodeWithText(label).assertIsDisplayed()
        c.onNodeWithText("All").performClick()
        c.onNode(hasContentDescription("Shuffle")).performClick()
        assertEquals(listOf(RepeatChoice.All), repeats)
        assertEquals(listOf(true), shuffles)
    }

    @Test fun `a book has no options and says it resumes`() {
        shown(NfcSheetState(book))
        c.onNodeWithText(NfcText.ResumeNote).assertIsDisplayed()
        c.onNodeWithText("Shuffle").assertDoesNotExist()
        c.onNodeWithText(NfcText.HoldTag).assertIsDisplayed()
    }

    @Test fun `writing shows a message and hides the options`() {
        shown(NfcSheetState(album, phase = NfcPhase.Writing))
        c.onNodeWithText(NfcText.Writing).assertIsDisplayed()
        c.onNodeWithText("Shuffle").assertDoesNotExist()
    }

    @Test fun `success says the tag is written`() {
        var closed = 0
        shown(NfcSheetState(song, phase = NfcPhase.Done, result = WriteResult.Written), actions = NfcSheetActions(onClose = { closed++ }))
        c.onNodeWithText(NfcText.Written).assertIsDisplayed()
        c.onNodeWithTag(NfcTags.Done).performClick()
        assertEquals(1, closed)
    }

    @Test fun `a failure says why and offers Try again`() {
        var again = 0
        shown(NfcSheetState(song, phase = NfcPhase.Failed, result = WriteResult.TooSmall(150, 48)), actions = NfcSheetActions(onTryAgain = { again++ }))
        c.onNodeWithText("This tag is too small. It needs 150 bytes.").assertIsDisplayed()
        c.onNodeWithText(NfcText.HoldTag).assertDoesNotExist()
        c.onNodeWithText(NfcText.TryAgain).performClick()
        assertEquals(1, again)
    }

    @Test fun `with NFC off it says so and offers the settings`() {
        var opened = 0
        shown(NfcSheetState(song), nfcOn = false, actions = NfcSheetActions(onOpenSettings = { opened++ }))
        c.onNodeWithText(NfcText.NfcOff).assertIsDisplayed()
        c.onNodeWithText(NfcText.HoldTag).assertDoesNotExist()
        c.onNodeWithText(NfcText.OpenNfcSettings).performClick()
        assertEquals(1, opened)
    }

    private class RecordingNfc(override val available: Boolean) : NfcUi {
        val opened = mutableListOf<NfcTarget>()
        override fun open(target: NfcTarget) { opened += target }
        override fun openLoaded(state: PlayerState) = Unit
    }

    @Test fun `the song menu offers the row only with NFC and opens the sheet`() {
        val nfc = RecordingNfc(available = true)
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(900)) {
            CompositionLocalProvider(LocalLibraryUi provides FakeLibraryUi(), LocalNfcUi provides nfc) {
                MenuEntries(trackMenuEntries(F.songs[1], liked = false, onAddToPlaylist = {}))
            }
        }
        c.onNodeWithText(NfcText.ActionLabel).performClick()
        assertEquals(listOf(F.songs[1].id), nfc.opened.map { it.id })
        assertEquals(TagKind.Track, nfc.opened.single().kind)
    }

    @Test fun `the song menu has no row on a phone without NFC`() {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(900)) {
            CompositionLocalProvider(LocalLibraryUi provides FakeLibraryUi(), LocalNfcUi provides RecordingNfc(available = false)) {
                MenuEntries(trackMenuEntries(F.songs[1], liked = false, onAddToPlaylist = {}))
            }
        }
        c.onNodeWithText(NfcText.ActionLabel).assertDoesNotExist()
    }

    private val playlist = NfcTarget(TagKind.Playlist, "p1", "Road Trip", "", "al1")

    @Test fun `a playlist has the switch for other accounts with its help line`() {
        val seen = mutableListOf<Boolean>()
        shown(NfcSheetState(playlist), actions = NfcSheetActions(onOthers = { seen += it }))
        c.onNodeWithText(NfcText.OthersCanUse).assertIsDisplayed()
        c.onNodeWithText(NfcText.OthersHelp).assertIsDisplayed()
        c.onNode(hasContentDescription(NfcText.OthersCanUse)).performClick()
        assertEquals(listOf(false), seen)
    }

    @Test fun `the note shows when the setting could not be changed`() {
        shown(NfcSheetState(playlist, othersNote = NfcText.OthersOnFailed))
        c.onNodeWithText(NfcText.OthersOnFailed).assertIsDisplayed()
    }

    @Test fun `after the tag is written the note is still shown`() {
        shown(NfcSheetState(playlist, phase = NfcPhase.Done, result = WriteResult.Written, othersNote = NfcText.OthersOnFailed))
        c.onNodeWithText(NfcText.Written).assertIsDisplayed()
        c.onNodeWithText(NfcText.OthersOnFailed).assertIsDisplayed()
    }

    @Test fun `a song has no switch for other accounts`() {
        shown(NfcSheetState(song))
        c.onNodeWithText(NfcText.OthersCanUse).assertDoesNotExist()
    }

    @Test fun `an album has no switch for other accounts`() {
        shown(NfcSheetState(album))
        c.onNodeWithText(NfcText.OthersCanUse).assertDoesNotExist()
    }

    @Test fun `Liked Songs has no switch for other accounts`() {
        shown(NfcSheetState(NfcTarget(TagKind.Playlist, LikedTagId, "Liked Songs")))
        c.onNodeWithText(NfcText.OthersCanUse).assertDoesNotExist()
    }
}
