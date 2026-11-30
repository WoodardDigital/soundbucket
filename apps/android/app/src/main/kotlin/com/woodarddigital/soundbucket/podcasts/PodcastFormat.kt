package com.woodarddigital.soundbucket.podcasts

import com.woodarddigital.soundbucket.core.designsystem.formatAlbumLength
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.time.temporal.ChronoUnit
import java.util.Locale

/*
 * Pure formatters for the podcast screens, ported from `apps/web/src/lib/podcasts/format.ts` so the wording and the
 * rounding match the web.
 */

/** The text of the unplayed badge: hidden at 0 (null), `99+` above 99. */
fun badgeText(n: Int): String? = when {
    n <= 0 -> null
    n > 99 -> "99+"
    else -> n.toString()
}

/** Spoken label of the unplayed badge. */
fun badgeLabel(n: Int): String = "$n unplayed ${if (n == 1) "episode" else "episodes"}"

/**
 * `Today`, `Yesterday`, `3 days ago`, `Last week`, `2 weeks ago`, else a short date. Days are calendar days in [zone],
 * not 24-hour spans.
 */
fun relativeDay(
    ts: Long,
    now: Long = System.currentTimeMillis(),
    zone: ZoneId = ZoneId.systemDefault(),
    locale: Locale = Locale.getDefault(),
): String {
    val then = Instant.ofEpochMilli(ts).atZone(zone).toLocalDate()
    val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
    val days = ChronoUnit.DAYS.between(then, today)
    return when {
        days <= 0 -> "Today"
        days == 1L -> "Yesterday"
        days < 7 -> "$days days ago"
        days < 14 -> "Last week"
        days < 31 -> "${days / 7} weeks ago"
        else -> shortDate(ts, zone, locale)
    }
}

/** `Nov 3, 2026`, like `toLocaleDateString(undefined, {month: "short", day: "numeric", year: "numeric"})`. */
fun shortDate(ts: Long, zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault()): String =
    DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(locale).format(Instant.ofEpochMilli(ts).atZone(zone))

fun episodeProgressPct(e: EpisodeSummary): Int {
    val p = e.progress ?: return 0
    if (p.durationMs <= 0) return 0
    if (p.isFinished) return 100
    return minOf(100L, Math.round(p.positionMs.toDouble() / p.durationMs * 100)).toInt()
}

fun isPlayed(e: EpisodeSummary): Boolean = e.progress?.isFinished == true

fun isInProgress(e: EpisodeSummary): Boolean {
    val p = e.progress ?: return false
    return !p.isFinished && p.positionMs > 0
}

/**
 * The meta line of a row: `Today · 46 min`, `28 min left · 30%` (in progress), `Last week · 52 min · Played`.
 * [withShow] puts the show name first (Latest episodes).
 */
fun episodeMeta(
    e: EpisodeSummary,
    withShow: Boolean = false,
    now: Long = System.currentTimeMillis(),
    zone: ZoneId = ZoneId.systemDefault(),
): String {
    val parts = mutableListOf<String>()
    if (withShow) parts += e.podcastTitle
    val dur = e.durationMs ?: e.progress?.durationMs?.takeIf { it > 0 }
    val p = e.progress
    if (isInProgress(e) && p != null && p.durationMs > 0) {
        parts += "${formatAlbumLength(p.durationMs - p.positionMs)} left"
        parts += "${episodeProgressPct(e)}%"
        return parts.joinToString(" · ")
    }
    parts += relativeDay(e.pubDate, now, zone)
    if (dur != null && dur > 0) parts += formatAlbumLength(dur)
    if (isPlayed(e)) parts += "Played"
    return parts.joinToString(" · ")
}

/** Short manager-facing reason for a failing feed (`feed_unreachable` and the like), as `feedErrorReason` on the web. */
fun feedErrorReason(lastError: String?): String {
    if (lastError.isNullOrEmpty()) return "unknown error"
    val code = lastError.split(Regex("[\\s:]"), limit = 2).first()
    return when (code) {
        "feed_unreachable" -> "the feed couldn't be reached"
        "feed_url_blocked" -> "the address is no longer allowed"
        "not_a_feed" -> "it stopped being a podcast feed"
        "feed_too_large" -> "the feed is too large"
        "timeout" -> "the request timed out"
        "bad_status" -> "the server returned an error"
        else -> lastError.take(80)
    }
}

/**
 * When the list is re-read while a show still has no cover (the server fetches covers in the background). A bounded
 * one-shot schedule, not polling: at most these four re-reads after a user-started load, then it stops for good.
 */
val COVER_RETRY_DELAYS_MS: List<Long> = listOf(3_000L, 6_000L, 12_000L, 24_000L)

/** How a show's episode count reads in a hero or list. */
fun episodeCountText(n: Int): String = "$n ${if (n == 1) "episode" else "episodes"}"
