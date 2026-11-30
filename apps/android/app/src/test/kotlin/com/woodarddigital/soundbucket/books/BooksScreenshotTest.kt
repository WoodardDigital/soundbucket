package com.woodarddigital.soundbucket.books

import com.woodarddigital.soundbucket.core.database.dao.BookStatus
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.model.SeriesRef
import com.woodarddigital.soundbucket.screenshot.ScreenSize
import com.woodarddigital.soundbucket.screenshot.ScreenshotTest
import com.woodarddigital.soundbucket.screenshot.ScreenshotTheme
import org.junit.Test

class BooksScreenshotTest : ScreenshotTest() {
    private val libs = listOf(LibraryOption("lib-books", "Audiobooks"), LibraryOption("lib-2", "Kids"))
    private val shelf = listOf(
        book("b1", "Pride and Prejudice", progress = progress(20_000_000)),
        book("b2", "Moby-Dick", authors = listOf("Herman Melville"), progress = progress(70_000_000, 70_000_000, finished = true)),
        book("b3", "The Odyssey", authors = listOf("Homer")),
        book("b4", "Guards! Guards!", authors = listOf("Terry Pratchett"), series = listOf(SeriesRef("s1", "Discworld", "8"))),
        book("b5", "Men at Arms", authors = listOf("Terry Pratchett"), series = listOf(SeriesRef("s1", "Discworld", "15"))),
        book("b6", "Dracula", authors = listOf("Bram Stoker")),
    )

    private fun state(
        view: BooksView = BooksView.GRID,
        phase: BooksPhase = BooksPhase.Content,
        books: List<com.woodarddigital.soundbucket.core.model.ItemSummary> = shelf,
        banner: BooksBanner? = null,
        error: String? = null,
        status: BookStatus = BookStatus.ALL,
    ) = BooksUiState(libraries = libs, libraryId = "lib-books", view = view, books = books, phase = phase, banner = banner, errorMessage = error, status = status)

    private val tall = ScreenSize.phoneTall(1300)

    @Test fun grid() = screenshots.assertScreen("books_grid", size = tall) { BooksContent(state()) }

    @Test fun series() = screenshots.assertScreen("books_series", size = tall) { BooksContent(state(BooksView.SERIES)) }

    @Test fun gridTablet() = screenshots.assertScreen(
        "books_grid",
        themes = listOf(ScreenshotTheme.Modern, ScreenshotTheme.ClassicLight),
        size = ScreenSize.Tablet,
    ) { BooksContent(state()) }

    @Test fun loading() = screenshots.assertScreen("books_loading") { BooksContent(state(phase = BooksPhase.Loading, books = emptyList())) }

    @Test fun empty() = screenshots.assertScreen("books_empty") { BooksContent(state(phase = BooksPhase.Empty, books = emptyList(), status = BookStatus.FINISHED)) }

    @Test fun error() = screenshots.assertScreen("books_error") {
        BooksContent(state(phase = BooksPhase.Error, books = emptyList(), error = BOOKS_ERROR_NETWORK))
    }

    @Test fun offlineWithCache() = screenshots.assertScreen("books_offline", size = tall) {
        BooksContent(state(banner = BooksBanner(BOOKS_BANNER_OFFLINE, SbBannerKind.Offline)))
    }
}
