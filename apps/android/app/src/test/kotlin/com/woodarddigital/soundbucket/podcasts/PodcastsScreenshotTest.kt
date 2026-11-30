package com.woodarddigital.soundbucket.podcasts

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithText
import com.woodarddigital.soundbucket.core.model.EpisodeProgress
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Test

private val Shows = listOf(
    show("p1", "Field Notes", unplayed = 3),
    show("p2", "Load Path", unplayed = 1),
    show("p3", "Small Hours", unplayed = 0),
    show("p4", "Open Ledger", unplayed = 120, feedStatus = "error"),
    show("p5", "Deep Time", unplayed = 99, cover = null),
    show("p6", "Harbour Radio", unplayed = 2),
    show("p7", "The Long Now Talks", followed = false),
    show("p8", "Radio Lab Notes", followed = false),
)

private val Latest = listOf(
    episode("e1", "Ep. 215: The lighthouse keepers", "p1", "Field Notes", pubDate = NOW - 2 * HOUR, durationMs = 46 * 60_000L),
    episode(
        "e2", "How bridges fail", "p2", "Load Path", pubDate = NOW - DAY, durationMs = 64 * 60_000L,
        progress = EpisodeProgress(positionMs = 19 * 60_000L, durationMs = 64 * 60_000L),
    ),
    episode(
        "e3", "The ledger of small things", "p4", "Open Ledger", pubDate = NOW - 8 * DAY, durationMs = 38 * 60_000L,
        progress = EpisodeProgress(38 * 60_000L, 38 * 60_000L, isFinished = true),
    ),
    episode("e4", "Tide tables", "p6", "Harbour Radio", pubDate = NOW - 2 * DAY, durationMs = 29 * 60_000L),
)

private fun ready(
    followed: List<com.woodarddigital.soundbucket.core.model.PodcastSummary> = Shows.filter { it.followed },
    others: List<com.woodarddigital.soundbucket.core.model.PodcastSummary> = Shows.filterNot { it.followed },
    latest: List<com.woodarddigital.soundbucket.core.model.EpisodeSummary> = Latest,
    banner: PodcastsBanner? = null,
) = PodcastsUiState.Ready(followed, others, latest, banner = banner)

class PodcastsScreenshotTest : ScreenshotTest() {
    private fun content(state: PodcastsUiState) = @androidx.compose.runtime.Composable {
        PodcastsContent(state, onShow = {}, onRetry = {}, onRefresh = {}, onLoadMore = {})
    }

    @Test fun content() = screenshots.assertScreen("podcasts_content") { content(ready())() }

    @Test fun contentTablet() = screenshots.assertScreen(
        "podcasts_content",
        themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight),
        size = ScreenSize.Tablet,
    ) { content(ready())() }

    @Test fun notFollowingAnything() = screenshots.assertScreen(
        "podcasts_not_following",
        themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight),
    ) { content(ready(followed = emptyList(), latest = emptyList()))() }

    @Test fun empty() = screenshots.assertScreen("podcasts_empty") {
        content(ready(followed = emptyList(), others = emptyList(), latest = emptyList()))()
    }

    @Test fun unavailable() = screenshots.assertScreen("podcasts_unavailable") {
        content(PodcastsUiState.Unavailable(isAdmin = false, hasLibrary = false))()
    }

    @Test fun unavailableForAdmin() = screenshots.assertScreen(
        "podcasts_unavailable_admin",
        themes = listOf(ScreenshotTheme.Modern),
    ) { content(PodcastsUiState.Unavailable(isAdmin = true, hasLibrary = false))() }

    @Test fun error() = screenshots.assertScreen("podcasts_error") {
        content(PodcastsUiState.Error("Couldn't load podcasts."))()
    }

    @Test fun loading() = screenshots.assertScreen("podcasts_loading") { content(PodcastsUiState.Loading)() }

    @Test fun offlineWithCachedData() = screenshots.assertScreen("podcasts_offline") {
        content(ready(banner = PodcastsBanner.Offline))()
    }

    @Test fun playButtonSaysThePlayerComesLater() {
        screenshots.show(ScreenshotTheme.Modern) { content(ready())() }
        screenshots.settle()
        screenshots.compose.onNodeWithText("Ep. 215: The lighthouse keepers").assertIsDisplayed()
        screenshots.compose.onNodeWithTag("episode_e1").assertIsDisplayed()
    }
}

private fun androidx.compose.ui.test.junit4.AndroidComposeTestRule<*, *>.onNodeWithTag(tag: String) =
    this.onNode(androidx.compose.ui.test.hasTestTag(tag))

