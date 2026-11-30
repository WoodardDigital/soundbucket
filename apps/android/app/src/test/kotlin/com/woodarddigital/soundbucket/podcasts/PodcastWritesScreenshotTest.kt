package com.woodarddigital.soundbucket.podcasts

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.DiscoverResult
import com.woodarddigital.soundbucket.core.model.PodcastCapabilities
import com.woodarddigital.soundbucket.core.model.Retention
import com.woodarddigital.soundbucket.core.model.StorageUsage
import com.woodarddigital.soundbucket.music.FakeLibraryUi
import com.woodarddigital.soundbucket.music.LocalLibraryUi
import com.woodarddigital.soundbucket.music.MenuEntries
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Test

/** Pictures of the A4 podcast screens: add, mode, the show menu, the episode sheet's pin button and a manager's page. */
class PodcastWritesScreenshotTest : ScreenshotTest() {
    private val lib = podcastLibrary()
    private val caps = PodcastCapabilities(enabled = true, preserve = true, discovery = true)
    private val readOnly = PodcastCapabilities(enabled = true, preserve = false, preserveReason = "read_only", discovery = true, storage = StorageUsage(0, 0))

    @Composable
    private fun Sheet(ui: FakeLibraryUi = FakeLibraryUi(podcastLibraries = listOf(lib)), content: @Composable () -> Unit) {
        CompositionLocalProvider(LocalLibraryUi provides ui) {
            Box(Modifier.fillMaxWidth().background(SbTheme.colors.surface2)) { content() }
        }
    }

    private val results = listOf(
        DiscoverResult("Slow Radio", "Ann Hale", "https://slow.example/feed.xml", "42", 120),
        DiscoverResult("Slow Burn Politics", "Third Rail", "https://burn.example/feed.xml", null, null),
        DiscoverResult("The Slow Lane", null, "https://lane.example/feed.xml", "7", 18),
    )

    @Test fun addPodcastWithResults() = screenshots.assertScreen("podcast_add_results", size = ScreenSize.phoneTall(1150)) {
        Sheet { AddPodcastContent(caps, {}, {}, initialResults = results) }
    }

    @Test fun addPodcastWithStorageBlocked() = screenshots.assertScreen(
        "podcast_add_read_only", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight), size = ScreenSize.phoneTall(700),
    ) { Sheet { AddPodcastContent(readOnly.copy(discovery = false), {}, {}) } }

    @Test fun modeSheetSavingEpisodes() = screenshots.assertScreen("podcast_mode_preserve", size = ScreenSize.phoneTall(860)) {
        Sheet {
            ModeSheetContent(
                detail("p1", manage = true, storageMode = "preserve").copy(retention = Retention("days", 90), keepVideo = true, preservedCount = 12),
                caps, onSaved = {},
            )
        }
    }

    @Test fun modeSheetStreamWithSavingBlocked() = screenshots.assertScreen(
        "podcast_mode_blocked", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight), size = ScreenSize.phoneTall(520),
    ) { Sheet { ModeSheetContent(detail("p1", manage = true), readOnly, onSaved = {}) } }

    @Test fun showMenuForAManager() = screenshots.assertScreen("podcast_show_menu_manager", size = ScreenSize.phoneTall(520)) {
        Sheet {
            MenuEntries(
                showMenuEntries(detail("p1", manage = true).copy(siteUrl = "https://field.example", feedUrl = "https://field.example/rss", preservedCount = 4), false, ShowMenuActions()),
                title = "Field Notes",
            )
        }
    }

    @Test fun showMenuForAListenerOffline() = screenshots.assertScreen(
        "podcast_show_menu_listener", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight), size = ScreenSize.phoneTall(200),
    ) { Sheet { MenuEntries(showMenuEntries(detail("p1", manage = false).copy(siteUrl = "https://field.example"), true, ShowMenuActions()), title = "Field Notes") } }

    @Test fun episodeSheetWithPin() = screenshots.assertScreen("podcast_episode_sheet_pin", size = ScreenSize.phoneTall(620)) {
        Sheet {
            EpisodeSheetContent(
                EpisodeSheetUi(episode("e1", "Ep. 215: The lighthouse keepers", pubDate = NOW - 2 * HOUR, preserved = true), "Two keepers on the last staffed light in the north.", EpisodeSheetUi.Phase.Loaded),
                NOW, onPlay = {}, played = false, onTogglePlayed = {},
                pin = PinAction(pinned = false, enabled = true, note = "Pinned episodes are copied to the server's storage.", onToggle = {}),
            )
        }
    }

    @Test fun showPageForAManager() = screenshots.assertScreen("podcast_detail_manager", size = ScreenSize.phoneTall(1200)) {
        CompositionLocalProvider(LocalLibraryUi provides FakeLibraryUi()) {
            PodcastDetailContent(
                PodcastDetailUiState.Ready(
                    detail("p1", manage = true, storageMode = "preserve").copy(siteUrl = "https://field.example", feedUrl = "https://field.example/rss", preservedCount = 4),
                    listOf(episode("e1", pubDate = NOW - 2 * HOUR), episode("e2", pubDate = NOW - DAY, preserved = true)),
                    capabilities = caps,
                ),
                onBack = {}, onRetry = {}, onRefresh = {}, onSort = {}, onLoadMore = {}, onOpenEpisode = {}, onCloseEpisode = {}, now = NOW,
            )
        }
    }

    /** Selecting episodes on a show: checks on the rows and the bar with Mark played / unplayed. */
    @Test fun showPageSelecting() = screenshots.assertScreen("podcast_detail_selecting", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight), size = ScreenSize.phoneTall(1200)) {
        CompositionLocalProvider(LocalLibraryUi provides FakeLibraryUi()) {
            PodcastDetailContent(
                PodcastDetailUiState.Ready(
                    detail("p1", manage = true, storageMode = "preserve"),
                    listOf(episode("e1", pubDate = NOW - 2 * HOUR), episode("e2", pubDate = NOW - DAY), episode("e3", pubDate = NOW - 2 * DAY)),
                    capabilities = caps,
                ),
                onBack = {}, onRetry = {}, onRefresh = {}, onSort = {}, onLoadMore = {}, onOpenEpisode = {}, onCloseEpisode = {}, now = NOW,
                initialSelection = setOf("e2"),
            )
        }
    }

    @Test fun podcastsListWithAddButton() = screenshots.assertScreen("podcasts_with_add", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)) {
        CompositionLocalProvider(LocalLibraryUi provides FakeLibraryUi(podcastLibraries = listOf(lib))) {
            PodcastsContent(
                PodcastsUiState.Ready(listOf(show("p1", "Field Notes", unplayed = 3)), listOf(show("p2", "Radio Lab Notes", followed = false)), emptyList(), capabilities = caps),
                onShow = {}, onRetry = {}, onRefresh = {}, onLoadMore = {},
            )
        }
    }
}
