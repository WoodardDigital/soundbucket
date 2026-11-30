package com.woodarddigital.soundbucket.books

import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.model.SeriesRef
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Test

class BookDetailScreenshotTest : ScreenshotTest() {
    private val now = 1_700_000_600_000L
    private val tall = ScreenSize.phoneTall(1500)
    private val long = "It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in " +
        "want of a wife. However little known the feelings or views of such a man may be on his first entering a neighbourhood."

    private fun state(
        detail: com.woodarddigital.soundbucket.core.model.ItemDetail = bookDetail(
            progress = progress(15_000_000),
            description = long,
            series = listOf(SeriesRef("s1", "Austen", "1")),
            bookmarks = listOf(bookmark("m1", 6_000_000, "Lovely scene"), bookmark("m2", 31_000_000)),
        ),
        tab: BookTab = BookTab.Chapters,
        expanded: Boolean = false,
        banner: BookDetailBanner? = null,
        phase: BookDetailPhase = BookDetailPhase.Content,
        failure: BookFailure? = null,
    ) = BookDetailUiState(phase, failure, detail, true, tab, expanded, banner, nowMs = now)

    @Test fun chapters() = screenshots.assertScreen("book_chapters", size = tall) { BookDetailContent(state()) }

    @Test fun chaptersTablet() = screenshots.assertScreen(
        "book_chapters",
        themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight),
        size = ScreenSize.Tablet,
    ) { BookDetailContent(state()) }

    @Test fun bookmarks() = screenshots.assertScreen("book_bookmarks", size = tall) { BookDetailContent(state(tab = BookTab.Bookmarks)) }

    @Test fun noBookmarks() = screenshots.assertScreen("book_no_bookmarks", themes = listOf(ScreenshotTheme.Modern)) {
        BookDetailContent(state(detail = bookDetail(), tab = BookTab.Bookmarks))
    }

    @Test fun finished() = screenshots.assertScreen("book_finished", themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight), size = tall) {
        BookDetailContent(state(detail = bookDetail(progress = progress(41_700_000, finished = true)), expanded = true))
    }

    @Test fun loading() = screenshots.assertScreen("book_loading") {
        BookDetailContent(BookDetailUiState(phase = BookDetailPhase.Loading, detail = null, hasDetail = false))
    }

    @Test fun offlineNotSaved() = screenshots.assertScreen("book_offline") {
        BookDetailContent(BookDetailUiState(phase = BookDetailPhase.Failure, failure = BookFailure.Offline, detail = null, hasDetail = false))
    }

    @Test fun notFound() = screenshots.assertScreen("book_not_found", themes = listOf(ScreenshotTheme.Modern)) {
        BookDetailContent(BookDetailUiState(phase = BookDetailPhase.Failure, failure = BookFailure.NotFound, detail = null, hasDetail = false))
    }

    @Test fun error() = screenshots.assertScreen("book_error", themes = listOf(ScreenshotTheme.Modern)) {
        BookDetailContent(BookDetailUiState(phase = BookDetailPhase.Failure, failure = BookFailure.Error, detail = null, hasDetail = false))
    }

    @Test fun offlineWithCache() = screenshots.assertScreen("book_offline_cached", size = tall) {
        BookDetailContent(state(banner = BookDetailBanner(BOOK_BANNER_OFFLINE, SbBannerKind.Offline)))
    }
}
