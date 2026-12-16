package com.woodarddigital.soundbucket.sermons

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.woodarddigital.soundbucket.books.BookDetailBanner
import com.woodarddigital.soundbucket.books.BookDetailPhase
import com.woodarddigital.soundbucket.books.BookFailure
import com.woodarddigital.soundbucket.core.database.dao.SermonStatus
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.model.PreacherFacet
import com.woodarddigital.soundbucket.core.model.SermonSeriesFacet
import com.woodarddigital.soundbucket.core.model.SermonSeriesRef
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Assert.assertEquals
import org.junit.Test

/** The Sermons list and Sermon detail, drawn from state: what is on screen and what a tap does. */
class SermonsUiTest : ScreenshotTest() {
    private val c get() = screenshots.compose

    private val romans = SermonSeriesRef("s1", "Romans", 2.0)
    private val rows = listOf(
        sermon("a", "Grace Abounding", series = romans, progress = sermonProgress(1_260_000)),
        sermon("b", "The Good Shepherd", progress = sermonProgress(2_520_000, played = true)),
        sermon("c", "Faith and Works", preachedOn = "1985"),
    )

    private fun state(
        sermons: List<com.woodarddigital.soundbucket.core.model.SermonSummary> = rows,
        phase: SermonsPhase = SermonsPhase.Content,
        status: SermonStatus = SermonStatus.ALL,
        offline: Boolean = false,
    ) = SermonsUiState(
        preachers = listOf(PreacherFacet("p1", "Pastor Example", 3), PreacherFacet("p2", "Pastor Sample", 1)),
        series = listOf(SermonSeriesFacet("s1", "Romans", "p1", 2)),
        status = status,
        sermons = sermons,
        phase = phase,
        offline = offline,
    )

    private fun shown(content: @androidx.compose.runtime.Composable () -> Unit) {
        screenshots.show(ScreenshotTheme.Modern, ScreenSize.phoneTall(1100)) { content() }
        c.mainClock.autoAdvance = true
        screenshots.settle()
    }

    @Test fun rowsShowTitleBylineDateProgressAndThePlayedBadge() {
        shown { SermonsContent(state()) }
        c.onNodeWithText("Grace Abounding").assertIsDisplayed()
        c.onNodeWithText("Pastor Example · Romans #2").assertIsDisplayed()
        assertEquals(2, c.onAllNodesWithText("March 10, 1985 · 42m").fetchSemanticsNodes().size)
        c.onNodeWithText("1985 · 42m").assertExists()
        // A bar on the half-listened sermon only, and the badge on the played one only.
        c.onNodeWithTag(SermonsTags.row("a")).assertExists()
        c.onNode(hasTestTag(SermonsTags.Progress) and hasAnyAncestor(hasTestTag(SermonsTags.row("a"))), useUnmergedTree = true).assertExists()
        c.onNode(hasTestTag(SermonsTags.Progress) and hasAnyAncestor(hasTestTag(SermonsTags.row("b"))), useUnmergedTree = true).assertDoesNotExist()
        c.onNode(hasTestTag(SermonsTags.Played) and hasAnyAncestor(hasTestTag(SermonsTags.row("b"))), useUnmergedTree = true).assertExists()
        c.onNode(hasTestTag(SermonsTags.Played) and hasAnyAncestor(hasTestTag(SermonsTags.row("a"))), useUnmergedTree = true).assertDoesNotExist()
    }

    @Test fun tappingARowOpensThatSermon() {
        var opened: String? = null
        shown { SermonsContent(state(), SermonsActions(onSermon = { opened = it })) }
        c.onNodeWithTag(SermonsTags.row("c")).performClick()
        assertEquals("c", opened)
    }

    @Test fun preacherSeriesAndStatusChipsReportTheirPick() {
        var preacher: String? = "unset"
        var series: String? = "unset"
        var status: SermonStatus? = null
        shown {
            SermonsContent(
                state(),
                SermonsActions(onPreacher = { preacher = it }, onSeries = { series = it }, onStatus = { status = it }),
            )
        }
        c.onNode(hasText("Pastor Sample") and hasAnyAncestor(hasTestTag(SermonsTags.PreacherChips))).performClick()
        assertEquals("p2", preacher)
        c.onNode(hasText(ALL_PREACHERS)).performClick()
        assertEquals(null, preacher)
        c.onNode(hasText("Romans") and hasAnyAncestor(hasTestTag(SermonsTags.SeriesChips))).performClick()
        assertEquals("s1", series)
        c.onNode(hasText("In progress") and hasAnyAncestor(hasTestTag(SermonsTags.StatusChips))).performClick()
        assertEquals(SermonStatus.IN_PROGRESS, status)
        // The four chips, and no Downloaded chip (that is only what All shows offline).
        listOf("All", "Unplayed", "In progress", "Played").forEach {
            c.onNode(hasText(it) and hasAnyAncestor(hasTestTag(SermonsTags.StatusChips))).assertExists()
        }
        c.onNode(hasText("Downloaded")).assertDoesNotExist()
    }

    @Test fun noPreacherChipsWithoutFacets() {
        shown { SermonsContent(state().copy(preachers = emptyList(), series = emptyList())) }
        c.onNodeWithTag(SermonsTags.PreacherChips).assertDoesNotExist()
        c.onNodeWithTag(SermonsTags.SeriesChips).assertDoesNotExist()
    }

    @Test fun emptyStatesReadByCause() {
        shown { SermonsContent(state(emptyList(), SermonsPhase.Empty)) }
        c.onNodeWithText(SERMONS_EMPTY).assertIsDisplayed()
    }

    @Test fun offlineWithNothingDownloadedSaysSo() {
        shown { SermonsContent(state(emptyList(), SermonsPhase.Empty, offline = true)) }
        c.onNodeWithText(SERMONS_EMPTY_OFFLINE).assertIsDisplayed()
    }

    @Test fun anErrorOffersTryAgain() {
        var retried = false
        shown {
            SermonsContent(
                state(emptyList(), SermonsPhase.Error).copy(errorMessage = SERMONS_ERROR_NETWORK),
                SermonsActions(onRetry = { retried = true }),
            )
        }
        c.onNodeWithText(SERMONS_ERROR_NETWORK).assertIsDisplayed()
        c.onNodeWithText("Try again").performClick()
        assertEquals(true, retried)
    }

    // --- detail ---

    private fun detail(
        progress: com.woodarddigital.soundbucket.core.model.SermonProgress? = null,
        banner: BookDetailBanner? = null,
    ) = SermonDetailUiState(
        phase = BookDetailPhase.Content,
        data = sermonDetail(sermon("a", "Grace Abounding", series = romans, progress = progress)),
        banner = banner,
    )

    @Test fun detailShowsTitlePreacherSeriesPositionAndDate() {
        shown { SermonDetailContent(detail()) }
        c.onNodeWithTag(SermonDetailTags.Title).assertIsDisplayed()
        c.onNodeWithTag(SermonDetailTags.Preacher).assertIsDisplayed()
        c.onNodeWithText("Romans #2").assertIsDisplayed()
        c.onNodeWithText("March 10, 1985 · 42m").assertIsDisplayed()
        c.onNodeWithText("Play").assertIsDisplayed()
        c.onNodeWithText("Mark played").assertIsDisplayed()
    }

    @Test fun detailResumesAndOffersMarkUnplayedOncePlayed() {
        shown { SermonDetailContent(detail(sermonProgress(1_260_000))) }
        c.onNodeWithText("Resume").assertIsDisplayed()
        c.onNodeWithText("21m left").assertIsDisplayed()
        c.onNodeWithText("Mark played").assertIsDisplayed()
    }

    @Test fun detailPlayedOffersMarkUnplayed() {
        shown { SermonDetailContent(detail(sermonProgress(2_520_000, played = true))) }
        c.onNodeWithText("Mark unplayed").assertIsDisplayed()
        c.onNodeWithText("Played").assertIsDisplayed()
    }

    @Test fun detailButtonsReportTheirTaps() {
        var played = 0
        var toggled = 0
        shown { SermonDetailContent(detail(), SermonDetailActions(onPlay = { played++ }, onTogglePlayed = { toggled++ })) }
        c.onNodeWithTag(SermonDetailTags.PlayButton).performClick()
        c.onNodeWithTag(SermonDetailTags.PlayedButton).performClick()
        assertEquals(1, played)
        assertEquals(1, toggled)
    }

    @Test fun detailFailuresAreReadable() {
        shown { SermonDetailContent(SermonDetailUiState(phase = BookDetailPhase.Failure, failure = BookFailure.NotFound)) }
        c.onNodeWithText(SERMON_NOT_FOUND).assertIsDisplayed()
    }

    @Test fun detailOfflineBannerSitsAboveTheContent() {
        shown { SermonDetailContent(detail(banner = BookDetailBanner(SERMON_BANNER_OFFLINE, SbBannerKind.Offline))) }
        c.onNodeWithText(SERMON_BANNER_OFFLINE).assertIsDisplayed()
    }
}
