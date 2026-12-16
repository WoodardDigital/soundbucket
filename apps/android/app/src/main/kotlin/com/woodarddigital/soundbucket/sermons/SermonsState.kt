package com.woodarddigital.soundbucket.sermons

import com.woodarddigital.soundbucket.books.BooksBanner
import com.woodarddigital.soundbucket.core.database.dao.SermonStatus
import com.woodarddigital.soundbucket.core.designsystem.formatDuration
import com.woodarddigital.soundbucket.core.model.PreacherFacet
import com.woodarddigital.soundbucket.core.model.SermonDetail
import com.woodarddigital.soundbucket.core.model.SermonProgress
import com.woodarddigital.soundbucket.core.model.SermonSeriesFacet
import com.woodarddigital.soundbucket.core.model.SermonSeriesRef
import com.woodarddigital.soundbucket.core.model.SermonSummary

const val SERMONS_TITLE = "Sermons"
const val SERMONS_SEARCH_HINT = "Search title, preacher or series"
const val SERMONS_SEARCH_LABEL = "Search sermons"
const val SERMONS_EMPTY = "No sermons match. Try another filter or search."
const val SERMONS_EMPTY_OFFLINE = "No sermons are downloaded on this phone."
const val SERMONS_ERROR_NETWORK = "Can't reach the server."
const val SERMONS_ERROR_OTHER = "Couldn't load sermons."
const val SERMONS_BANNER_OFFLINE = "Can't reach the server. Showing what's saved on this phone."
const val SERMONS_BANNER_ERROR = "Couldn't refresh. Showing what's saved on this phone."
const val ALL_PREACHERS = "All preachers"
const val ALL_SERIES = "All series"
const val SERMON_PLAYED_BADGE = "Played"
const val SERMON_DETAIL_TITLE = "Sermon"
const val SERMON_OFFLINE_TITLE = "You're offline"
const val SERMON_OFFLINE_BODY = "This sermon isn't saved on this phone, so it can't be shown right now."
const val SERMON_NOT_FOUND = "Sermon not found"
const val SERMON_ERROR = "Couldn't load this sermon"
const val SERMON_BANNER_OFFLINE = "Can't reach the server. Showing what's saved on this phone."
const val SERMON_BANNER_ERROR = "Couldn't refresh. Showing what's saved on this phone."

/** The four status chips. Downloaded is not a chip: it is what "All" shows while the phone is offline. */
val SermonChipStatuses = listOf(SermonStatus.ALL, SermonStatus.UNPLAYED, SermonStatus.IN_PROGRESS, SermonStatus.PLAYED)

val SermonStatus.label: String
    get() = when (this) {
        SermonStatus.ALL -> "All"
        SermonStatus.UNPLAYED -> "Unplayed"
        SermonStatus.IN_PROGRESS -> "In progress"
        SermonStatus.PLAYED -> "Played"
        SermonStatus.DOWNLOADED -> "Downloaded"
    }

enum class SermonsPhase { Loading, Content, Empty, Error }

data class SermonsUiState(
    val preachers: List<PreacherFacet> = emptyList(),
    val series: List<SermonSeriesFacet> = emptyList(),
    val preacherId: String? = null,
    val seriesId: String? = null,
    val query: String = "",
    val status: SermonStatus = SermonStatus.ALL,
    val sermons: List<SermonSummary> = emptyList(),
    val phase: SermonsPhase = SermonsPhase.Loading,
    val errorMessage: String? = null,
    /** A page is on its way (first page of a new query, or the next page). */
    val loading: Boolean = false,
    val banner: BooksBanner? = null,
    val refreshing: Boolean = false,
    /** The phone has no network: "All" lists what is downloaded. */
    val offline: Boolean = false,
)

private val MONTHS = listOf(
    "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December",
)

/**
 * `1985-03-10` -> "March 10, 1985", `1985-03` -> "March 1985", `1985` -> "1985". Anything else is shown as stored, so an
 * odd value is never hidden; blank is null.
 */
fun preachedOnText(preachedOn: String?): String? {
    val v = preachedOn?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val parts = v.split('-')
    val year = parts.getOrNull(0)?.takeIf { it.length == 4 && it.all(Char::isDigit) } ?: return v
    val month = parts.getOrNull(1)?.toIntOrNull()?.takeIf { it in 1..12 }
    val day = parts.getOrNull(2)?.toIntOrNull()?.takeIf { it in 1..31 }
    return when {
        parts.size == 1 -> year
        month == null -> v
        parts.size == 2 -> "${MONTHS[month - 1]} $year"
        day == null -> v
        else -> "${MONTHS[month - 1]} $day, $year"
    }
}

/** "Series name" or "Series name #3"; a position that is a whole number drops its ".0". */
fun seriesText(series: SermonSeriesRef?): String? {
    val s = series ?: return null
    val p = s.position ?: return s.name
    val n = if (p % 1.0 == 0.0) p.toLong().toString() else p.toString()
    return "${s.name} #$n"
}

/** Percent played from the freshest progress the repository merged in (100 when played, 0 when none). */
fun sermonPercent(progress: SermonProgress?): Int {
    if (progress == null) return 0
    if (progress.played) return 100
    if (progress.durationMs <= 0) return 0
    return Math.min(100, Math.round(progress.positionMs.toDouble() / progress.durationMs * 100).toInt())
}

fun sermonPlayed(progress: SermonProgress?): Boolean = progress?.played == true

/** Started and not finished: a bar is drawn. */
fun sermonInProgress(progress: SermonProgress?): Boolean = !sermonPlayed(progress) && sermonPercent(progress) > 0

/** "Pastor Example · Series #2" for a row; either part may be missing. */
fun sermonByline(preacher: String?, series: SermonSeriesRef?): String =
    listOfNotNull(preacher?.takeIf { it.isNotBlank() }, seriesText(series)).joinToString(" · ")

/** "March 10, 1985 · 42m" for a row. */
fun sermonMeta(preachedOn: String?, durationMs: Long?): String =
    listOfNotNull(preachedOnText(preachedOn), durationMs?.takeIf { it > 0 }?.let(::formatDuration)).joinToString(" · ")

fun SermonSummary.byline(): String = sermonByline(preacher?.name, series)

fun SermonSummary.meta(): String = sermonMeta(preachedOn, durationMs)

fun SermonDetail.byline(): String = sermonByline(preacher?.name, series)

/** What the detail screen's progress area and primary button need. */
data class SermonProgressView(
    val percent: Int,
    val played: Boolean,
    val started: Boolean,
    val summary: String,
    val left: String,
) {
    val playLabel: String get() = if (started) "Resume" else "Play"

    /** The toggle: "Mark played" until it is played, then "Mark unplayed". */
    val toggleLabel: String get() = if (played) "Mark unplayed" else "Mark played"
}

fun sermonProgressView(durationMs: Long?, progress: SermonProgress?): SermonProgressView {
    val played = sermonPlayed(progress)
    val pct = sermonPercent(progress)
    val started = pct > 0 && !played
    val duration = progress?.durationMs?.takeIf { it > 0 } ?: durationMs ?: 0
    val left = if (started) "${formatDuration(maxOf(0L, duration - (progress?.positionMs ?: 0)))} left" else ""
    val summary = when {
        played -> SERMON_PLAYED_BADGE
        started -> "$pct%"
        else -> "Not started"
    }
    return SermonProgressView(pct, played, started, summary, left)
}

/** The unfiltered cases of "no results" read differently from a filter that matches nothing. */
fun SermonsUiState.emptyText(): String = if (offline && status == SermonStatus.ALL && query.isEmpty()) SERMONS_EMPTY_OFFLINE else SERMONS_EMPTY
