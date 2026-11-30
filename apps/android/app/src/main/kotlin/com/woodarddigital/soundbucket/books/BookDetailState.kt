package com.woodarddigital.soundbucket.books

import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.core.designsystem.formatClock
import com.woodarddigital.soundbucket.core.designsystem.formatDuration
import com.woodarddigital.soundbucket.core.designsystem.formatLeft
import com.woodarddigital.soundbucket.core.designsystem.timeAgo
import com.woodarddigital.soundbucket.core.model.Bookmark
import com.woodarddigital.soundbucket.core.model.Chapter
import com.woodarddigital.soundbucket.core.model.ItemDetail

const val BOOK_OFFLINE_TITLE = "You're offline"
const val BOOK_OFFLINE_BODY = "This book isn't saved on this phone, so it can't be shown right now."
const val BOOK_NOT_FOUND = "Book not found"
const val BOOK_ERROR = "Couldn't load this book"
const val BOOK_NO_BOOKMARKS = "No bookmarks yet. Add one from the player."
const val BOOK_NO_CHAPTERS = "No chapters. Use the player to seek."
const val BOOK_BANNER_OFFLINE = "Can't reach the server. Showing what's saved on this phone."
const val BOOK_BANNER_ERROR = "Couldn't refresh. Showing what's saved on this phone."

/** More / Less appears above this many characters of description. */
const val DESCRIPTION_CLAMP_CHARS = 180

enum class BookTab { Chapters, Bookmarks }

enum class BookDetailPhase { Loading, Content, Failure }

enum class BookFailure { Offline, NotFound, Error }

data class BookDetailBanner(val text: String, val kind: SbBannerKind)

data class BookDetailUiState(
    val phase: BookDetailPhase = BookDetailPhase.Loading,
    val failure: BookFailure? = null,
    val detail: ItemDetail? = null,
    /** False while only list data is cached: the header can show, files and chapters are still on their way. */
    val hasDetail: Boolean = true,
    val tab: BookTab = BookTab.Chapters,
    val descriptionExpanded: Boolean = false,
    val banner: BookDetailBanner? = null,
    val refreshing: Boolean = false,
    val nowMs: Long = 0,
)

/** One message for the snackbar, with an optional bookmark to bring back on Undo. */
data class DetailMessage(val text: String, val undo: Bookmark? = null)

/** What the progress area and the primary button need, worked out from an [ItemDetail]. */
data class BookProgressView(
    val percent: Int,
    val finished: Boolean,
    val started: Boolean,
    val positionMs: Long,
    /** 0-based index of the current chapter, or -1 when there are no chapters. */
    val chapterIndex: Int,
    val summary: String,
    /** "6h 12m left" while started, else empty. */
    val left: String,
) {
    val playLabel: String get() = if (started) "Resume" else "Play"

    /** "Mark as not started" is offered once there is anything to clear: a position, or the finished flag. */
    val canMarkNotStarted: Boolean get() = finished || positionMs > 0
}

/** 0-based chapter containing [positionMs] (the first chapter before the first start); -1 for no chapters. */
fun chapterIndexAt(chapters: List<Chapter>, positionMs: Long): Int {
    if (chapters.isEmpty()) return -1
    val sorted = chapters.sortedBy { it.idx }
    val i = sorted.indexOfLast { positionMs >= it.startMs }
    return if (i < 0) 0 else i
}

fun bookProgressView(detail: ItemDetail): BookProgressView {
    val p = detail.progress
    val finished = p?.isFinished == true
    val pct = bookPercent(p)
    val started = pct > 0 && !finished
    val pos = p?.positionMs ?: 0
    val chapterIdx = chapterIndexAt(detail.chapters, pos)
    val summary = when {
        finished -> "Finished"
        !started -> "Not started"
        else -> listOfNotNull("$pct%", if (chapterIdx >= 0) "Chapter ${chapterIdx + 1}" else null).joinToString(" · ")
    }
    val dur = p?.durationMs?.takeIf { it > 0 } ?: detail.durationMs
    return BookProgressView(pct, finished, started, pos, chapterIdx, summary, if (started) formatLeft(dur - pos) else "")
}

fun bookByline(detail: ItemDetail): String = listOf(
    detail.authors.joinToString(", ") { it.name },
    if (detail.narrators.isNotEmpty()) "read by ${detail.narrators.joinToString(", ") { it.name }}" else "",
).filter { it.isNotEmpty() }.joinToString(" · ")

/** `11h 35m · 61 chapters`. */
fun bookMeta(detail: ItemDetail): String = listOf(
    formatDuration(detail.durationMs),
    if (detail.chapters.isNotEmpty()) "${detail.chapters.size} ${if (detail.chapters.size == 1) "chapter" else "chapters"}" else "",
).filter { it.isNotEmpty() }.joinToString(" · ")

/** `Discworld #3, Rincewind`. */
fun bookSeriesLine(detail: ItemDetail): String =
    detail.series.joinToString(", ") { s -> if (!s.sequence.isNullOrEmpty()) "${s.name} #${s.sequence}" else s.name }

/** `3 files · 412 MB` (empty until the files are known). */
fun bookFilesLine(detail: ItemDetail): String {
    if (detail.files.isEmpty()) return ""
    val n = detail.files.size
    return "$n ${if (n == 1) "file" else "files"} · ${formatBytes(detail.files.sumOf { it.size })}"
}

/** `Chapter 34 · 7:42 · 5 min ago`. */
fun bookmarkWhere(b: Bookmark, chapters: List<Chapter>, now: Long): String {
    val ci = chapterIndexAt(chapters, b.positionMs)
    return listOfNotNull(if (ci >= 0) "Chapter ${ci + 1}" else null, formatClock(b.positionMs), timeAgo(b.updatedAt, now))
        .joinToString(" · ")
}

fun bookmarkTabLabel(count: Int): String = if (count > 0) "Bookmarks ($count)" else "Bookmarks"
