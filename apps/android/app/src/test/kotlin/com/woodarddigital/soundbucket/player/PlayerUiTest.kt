package com.woodarddigital.soundbucket.player

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.woodarddigital.soundbucket.core.player.PlayKind
import com.woodarddigital.soundbucket.core.player.SleepMode
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PlayerUiTest : ScreenshotTest() {
    private val isLoading = SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Loading")
    private val isNotLoading = SemanticsMatcher.keyNotDefined(SemanticsProperties.StateDescription)
    private val client = RecordingPlayerClient()
    private var opened = 0

    @Test fun miniPlayerShowsTheChapterAndTimeLeftForABook() {
        val t = miniTexts(PlayerFixtures.book, PlayerFixtures.BOOK_POSITION)
        assertEquals("Chapter 2", t.title)
        assertEquals("Pride and Prejudice · 32m left", t.subtitle)
        // the progress line is chapter-scoped: 462 s of 1200 s
        assertEquals(0.385f, t.fraction, 0.001f)
    }

    @Test fun miniPlayerForMusicShowsTheArtistAndAnErrorReplacesIt() {
        assertEquals("J.S. Bach", miniTexts(PlayerFixtures.music, 1000).subtitle)
        assertEquals("Can't play. Check your connection.", miniTexts(PlayerFixtures.music.copy(error = "Can't play. Check your connection."), 0).subtitle)
    }

    @Test fun miniPlayerSaysWhenItIsWaitingForTheConnection() {
        val waiting = PlayerFixtures.book.copy(waitingForNetwork = true)
        assertEquals("Waiting for connection…", miniTexts(waiting, PlayerFixtures.BOOK_POSITION).subtitle)
        assertEquals("No connection", miniTexts(waiting.copy(error = "No connection"), 0).subtitle)
    }

    @Test fun miniPlayerButtonsAreWired() {
        screenshots.show(ScreenshotTheme.Modern) {
            MiniPlayer(PlayerFixtures.book, PlayerFixtures.BOOK_POSITION, client, onOpen = { opened++ })
        }
        screenshots.compose.onNodeWithTag(PlayerTags.PlayPause).performClick()
        screenshots.compose.onNodeWithContentDescription("Forward 30 seconds").performClick()
        screenshots.compose.onNodeWithContentDescription("Open player, Chapter 2").performClick()
        assertEquals(listOf("toggle", "skipForward"), client.calls)
        assertEquals(1, opened)
    }

    @Test fun theMiniPlayerSaysLoadingAndStaysTappableWhileBuffering() {
        screenshots.show(ScreenshotTheme.Modern) {
            MiniPlayer(PlayerFixtures.book.copy(isPlaying = false, buffering = true), PlayerFixtures.BOOK_POSITION, client, onOpen = {})
        }
        val button = screenshots.compose.onNodeWithTag(PlayerTags.PlayPause)
        button.assertContentDescriptionEquals("Pause")
        button.assert(isLoading)
        button.performClick()
        assertEquals(listOf("toggle"), client.calls)
    }

    @Test fun theFullPlayerSaysLoadingWhileBuffering() {
        screenshots.show(ScreenshotTheme.Modern) {
            MusicPlayerContent(PlayerFixtures.music.copy(isPlaying = false, buffering = true), 72_000, client, {}, MusicExtras())
        }
        val button = screenshots.compose.onNodeWithTag(PlayerTags.PlayPause)
        button.assert(isLoading)
        button.performClick()
        assertEquals(listOf("toggle"), client.calls)
    }

    @Test fun thePlayButtonDoesNotSayLoadingWhenNotBuffering() {
        screenshots.show(ScreenshotTheme.Modern) {
            MusicPlayerContent(PlayerFixtures.music.copy(isPlaying = false), 72_000, client, {}, MusicExtras())
        }
        val button = screenshots.compose.onNodeWithTag(PlayerTags.PlayPause)
        button.assertContentDescriptionEquals("Play")
        button.assert(isNotLoading)
    }

    @Test fun theSkipButtonShowsOnlyInsideASegmentAndSeeksPastIt() {
        var skipped = 0
        var menu = 0
        val active = com.woodarddigital.soundbucket.core.player.SkipUiState(
            active = com.woodarddigital.soundbucket.core.player.ActiveSkip("e1", "s1", "sponsor", 130_000),
        )
        screenshots.show(ScreenshotTheme.Modern) { SkipSegmentRow(active, onSkip = { skipped++ }, onMenu = { menu++ }) }
        val c = screenshots.compose
        c.onNodeWithText("Skip sponsor").assertIsDisplayed()
        c.onNodeWithText("Skip sponsor").performClick()
        c.onNodeWithTag(PlayerTags.SkipMenu).performClick()
        assertEquals(1, skipped)
        assertEquals(1, menu)
    }

    @Test fun noSkipButtonWithoutAnActiveSegment() {
        screenshots.show(ScreenshotTheme.Modern) { SkipSegmentRow(com.woodarddigital.soundbucket.core.player.SkipUiState(), {}, {}) }
        screenshots.compose.onNodeWithTag(PlayerTags.SkipSegment).assertDoesNotExist()
    }

    @Test fun theFlagMenuOffersTurnOffAndEveryReportReason() {
        val sent = mutableListOf<Pair<String, String?>>()
        val entries = skipMenuEntries { kind, reason -> sent += kind to reason }
        assertEquals(listOf("Turn off this segment"), entries.take(1).map { it.label })
        entries[0].onClick()
        entries.first { it.tag == "skip_report_not_an_ad" }.onClick()
        assertEquals(listOf("off" to null, "report" to "not_an_ad"), sent)
        assertEquals(6, entries.size)
    }

    @Test fun bookPlayerHasChapterNavigationAndSpokenExtras() {
        var speed = 0
        var sleep = 0
        var bookmark = 0
        var chapters = 0
        screenshots.show(ScreenshotTheme.ClassicDark) {
            BookPlayerContent(
                PlayerFixtures.book, PlayerFixtures.BOOK_POSITION, client, onCollapse = { opened++ },
                extras = SpokenExtras(onSpeed = { speed++ }, onSleep = { sleep++ }, onBookmark = { bookmark++ }, onChapters = { chapters++ }),
            )
        }
        val c = screenshots.compose
        c.onNodeWithText("Chapter 2").assertIsDisplayed()
        c.onNodeWithText("Book: 46% · 32m left").assertIsDisplayed()
        c.onNodeWithContentDescription("Previous chapter").performClick()
        c.onNodeWithContentDescription("Next chapter").performClick()
        c.onNodeWithContentDescription("Back 15 seconds").performClick()
        c.onNodeWithContentDescription("Forward 30 seconds").performClick()
        c.onNodeWithTag(PlayerTags.PlayPause).performClick()
        c.onNodeWithContentDescription("Playback speed 1.25×").performClick()
        c.onNodeWithContentDescription("Add bookmark").performClick()
        c.onNodeWithContentDescription("Chapters").performClick()
        c.onNodeWithContentDescription("Minimise player").performClick()
        assertEquals(listOf("previousChapter", "nextChapter", "skipBack", "skipForward", "toggle"), client.calls)
        assertEquals(listOf(1, 1, 1), listOf(speed, bookmark, chapters))
        assertEquals(1, opened)
        assertEquals(0, sleep)
    }

    @Test fun bookWithoutChaptersDisablesChapterButtons() {
        screenshots.show(ScreenshotTheme.Modern) {
            BookPlayerContent(PlayerFixtures.book.copy(book = null), 1000, client, {}, SpokenExtras())
        }
        screenshots.compose.onNodeWithContentDescription("Previous chapter").assertIsNotEnabled()
    }

    @Test fun musicPlayerControlsAndUpNext() {
        screenshots.show(ScreenshotTheme.Modern) {
            MusicPlayerContent(PlayerFixtures.music, 1000, client, {}, MusicExtras())
        }
        val c = screenshots.compose
        c.onNodeWithText("Playing from album · Goldberg Variations").assertIsDisplayed()
        c.onNodeWithText("Repeating this song").assertIsDisplayed()
        c.onNodeWithContentDescription("Shuffle on").performClick()
        c.onNodeWithContentDescription("Repeat one").performClick()
        c.onNodeWithContentDescription("Next track").performClick()
        c.onNodeWithContentDescription("Previous track").performClick()
        c.onNodeWithText("Variatio 2").performScrollTo().performClick()
        assertEquals(listOf("shuffle", "repeat", "next", "previous", "jumpTo:2"), client.calls)
        // 4 queued after this one: three shown, the rest behind "Show all"
        c.onNodeWithText("Variatio 4").assertDoesNotExist()
        c.onNodeWithText("Show all").performClick()
        // State written by the click reaches the composition at the next apply notification.
        c.runOnUiThread { androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications() }
        screenshots.settle()
        c.onNodeWithText("Variatio 4").assertExists()
    }

    @Test fun errorAlertOffersRetry() {
        screenshots.show(ScreenshotTheme.Modern) {
            EpisodePlayerContent(PlayerFixtures.episode.copy(error = "Can't play. Check your connection."), 0, client, {}, SpokenExtras())
        }
        screenshots.compose.onNodeWithTag("player_retry").performClick()
        assertEquals(listOf("retry"), client.calls)
    }

    @Test fun speedAndSleepLabels() {
        assertEquals("1×", speedLabel(1f))
        assertEquals("1.25×", speedLabel(1.25f))
        assertEquals("0.5×", speedLabel(0.5f))
        assertEquals("Sleep timer", sleepCaption(com.woodarddigital.soundbucket.core.player.SleepState()))
        assertEquals("15 min", sleepCaption(com.woodarddigital.soundbucket.core.player.SleepState(SleepMode.Minutes(15))))
        assertEquals("End of chapter", sleepCaption(com.woodarddigital.soundbucket.core.player.SleepState(SleepMode.EndOfChapter)))
        assertEquals(PlayKind.Book, PlayerFixtures.book.kind)
    }

    @Test fun sheetsAreWired() {
        var picked = 0f
        var mode: SleepMode? = null
        screenshots.show(ScreenshotTheme.Modern) {
            androidx.compose.foundation.layout.Column(androidx.compose.ui.Modifier.verticalScroll(androidx.compose.foundation.rememberScrollState())) {
                SpeedSheetContent(1f, onPick = { picked = it })
                SleepSheetContent(com.woodarddigital.soundbucket.core.player.SleepState(), true, onPick = { mode = it })
            }
        }
        val c = screenshots.compose
        c.onNodeWithText("2×").performClick()
        c.onNodeWithText("30 minutes").performClick()
        assertEquals(2f, picked, 0f)
        assertEquals(SleepMode.Minutes(30), mode)
    }

    @Test fun chaptersSheetJumpsToAChapter() {
        var chapter = -1
        screenshots.show(ScreenshotTheme.Modern) {
            ChaptersSheetContent(PlayerFixtures.chapters, 0, onPick = { chapter = it.idx })
        }
        screenshots.compose.onNodeWithText("Chapter 3").performClick()
        assertEquals(2, chapter)
    }
}
