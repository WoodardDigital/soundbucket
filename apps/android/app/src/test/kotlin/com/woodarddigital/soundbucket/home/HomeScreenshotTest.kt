package com.woodarddigital.soundbucket.home

import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import kotlinx.coroutines.runBlocking
import org.junit.Test

/** Home in its phases, in the three palettes, drawn from fake feeds. */
class HomeScreenshotTest : ScreenshotTest() {
    private val feed = runBlocking { buildFeed(richHome(), { _, _ -> 12 }, NOW) }
    private val all = listOf(HomeFilter.ALL, HomeFilter.BOOKS, HomeFilter.MUSIC, HomeFilter.PODCASTS)
    private val tall = ScreenSize.phoneTall(1500)

    private fun state(
        phase: HomePhase = HomePhase.Content,
        filter: HomeFilter = HomeFilter.ALL,
        feed: HomeFeed = this.feed,
        banner: HomeBanner? = null,
    ) = HomeUiState("Good evening", "A", phase, filter, all, true, feed, banner)

    @Test fun content() = screenshots.assertScreen("home_content", size = tall) { HomeContent(state()) }

    @Test fun contentTablet() = screenshots.assertScreen(
        "home_content",
        themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight),
        size = ScreenSize.Tablet,
    ) { HomeContent(state()) }

    @Test fun booksOnly() = screenshots.assertScreen("home_books", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight)) {
        HomeContent(state(filter = HomeFilter.BOOKS))
    }

    /** Long-pressed an episode: checks on the episode cards and rows, the bar with the bulk actions. */
    @Test fun selecting() = screenshots.assertScreen("home_selecting", size = tall) {
        HomeContent(state(), initialSelection = setOf("e1", "e3"))
    }

    @Test fun loading() = screenshots.assertScreen("home_loading") { HomeContent(state(HomePhase.Loading, feed = HomeFeed())) }

    @Test fun noLibraries() = screenshots.assertScreen("home_no_libraries") { HomeContent(state(HomePhase.NoLibraries, feed = HomeFeed())) }

    @Test fun scanning() = screenshots.assertScreen("home_scanning") { HomeContent(state(HomePhase.Scanning, feed = HomeFeed())) }

    @Test fun error() = screenshots.assertScreen("home_error") { HomeContent(state(HomePhase.Error, feed = HomeFeed())) }

    @Test fun offlineEmpty() = screenshots.assertScreen("home_offline_empty") { HomeContent(state(HomePhase.OfflineEmpty, feed = HomeFeed())) }

    @Test fun offlineWithCache() = screenshots.assertScreen("home_offline", size = tall) {
        HomeContent(state(banner = HomeBanner(HOME_BANNER_OFFLINE, SbBannerKind.Offline)))
    }
}
