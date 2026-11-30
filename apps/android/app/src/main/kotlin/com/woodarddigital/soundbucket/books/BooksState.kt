package com.woodarddigital.soundbucket.books

import com.woodarddigital.soundbucket.core.database.dao.BookSort
import com.woodarddigital.soundbucket.core.database.dao.BookStatus
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.model.ItemProgress
import com.woodarddigital.soundbucket.core.model.ItemSummary

const val BOOKS_SEARCH_HINT = "Search title or author"
const val BOOKS_EMPTY = "No books match. Try another filter or search."
const val BOOKS_ERROR_NETWORK = "Can't reach the server."
const val BOOKS_ERROR_OTHER = "Couldn't load books."
const val BOOKS_BANNER_OFFLINE = "Can't reach the server. Showing what's saved on this phone."
const val BOOKS_BANNER_ERROR = "Couldn't refresh. Showing what's saved on this phone."
const val ALL_LIBRARIES = "All libraries"

val BookSort.label: String
    get() = when (this) {
        BookSort.ADDED -> "Recently added"
        BookSort.TITLE -> "Title"
        BookSort.AUTHOR -> "Author"
        BookSort.PROGRESS -> "Progress"
    }

/** The status chips, ending with the local-only "Downloaded" chip (books with a complete download). */
val BookStatus.label: String
    get() = when (this) {
        BookStatus.ALL -> "All"
        BookStatus.IN_PROGRESS -> "In progress"
        BookStatus.NOT_STARTED -> "Not started"
        BookStatus.FINISHED -> "Finished"
        BookStatus.DOWNLOADED -> "Downloaded"
    }

data class LibraryOption(val id: String, val name: String)

/** The caller's explicit pick in the switcher. [id] null is "All libraries"; no choice at all means "use the default". */
data class LibraryChoice(val id: String?)

enum class BooksPhase { Loading, Content, Empty, Error }

data class BooksBanner(val text: String, val kind: SbBannerKind)

data class BooksUiState(
    val libraries: List<LibraryOption> = emptyList(),
    val libraryId: String? = null,
    val query: String = "",
    val sort: BookSort = BookSort.ADDED,
    val status: BookStatus = BookStatus.ALL,
    val view: BooksView = BooksView.GRID,
    val books: List<ItemSummary> = emptyList(),
    val phase: BooksPhase = BooksPhase.Loading,
    val errorMessage: String? = null,
    /** A page is on its way (first page of a new query, or the next page). */
    val loading: Boolean = false,
    val banner: BooksBanner? = null,
    val refreshing: Boolean = false,
) {
    val showLibrarySwitcher: Boolean get() = libraries.size > 1
    val libraryName: String get() = libraries.firstOrNull { it.id == libraryId }?.name ?: ALL_LIBRARIES
}

/** Percent listened from the freshest progress the repository merged into [item] (0 when there is none). */
fun bookPercent(progress: ItemProgress?): Int {
    if (progress == null || progress.durationMs <= 0) return 0
    if (progress.isFinished) return 100
    return Math.min(100, Math.round(progress.positionMs.toDouble() / progress.durationMs * 100).toInt())
}

fun bookFinished(item: ItemSummary): Boolean = item.progress?.isFinished == true

/** "Finished", "NN% listened" or "Not started", as the web's book card. */
fun bookStatusText(item: ItemSummary): String {
    val pct = bookPercent(item.progress)
    return when {
        bookFinished(item) -> "Finished"
        pct > 0 -> "$pct% listened"
        else -> "Not started"
    }
}

/** Authors joined by commas, as the web's `authorsLine`. */
fun authorsText(item: ItemSummary): String = item.authors.joinToString(", ") { it.name }
