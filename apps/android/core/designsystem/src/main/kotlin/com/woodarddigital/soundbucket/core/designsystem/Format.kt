package com.woodarddigital.soundbucket.core.designsystem

import java.text.DateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.roundToLong

/*
 * Pure formatters shared by the screens and the player. Ported string for string from `apps/web/src/lib/format.ts`,
 * so the app and the web show the same text. Keep the two in step.
 */

private fun secondsOf(ms: Long): Long = (ms / 1000.0).roundToLong()

/** `11h 35m`, `42m`, `45s`. Rounds to the whole second first, then drops seconds above one hour. */
fun formatDuration(ms: Long): String {
    val total = maxOf(0L, secondsOf(ms))
    val h = total / 3600
    val m = (total % 3600) / 60
    return when {
        h > 0 -> "${h}h ${m}m"
        m > 0 -> "${m}m"
        else -> "${total}s"
    }
}

/** `6h 12m left`. */
fun formatLeft(ms: Long): String = "${formatDuration(maxOf(0L, ms))} left"

/** Clock time: `7:42` or `1:02:03`. */
fun formatClock(ms: Long): String {
    val total = maxOf(0L, ms / 1000)
    val h = total / 3600
    val m = (total % 3600) / 60
    val s = total % 60
    val ss = s.toString().padStart(2, '0')
    return if (h > 0) "$h:${m.toString().padStart(2, '0')}:$ss" else "$m:$ss"
}

/** Track length for lists: `3:07`, `1:02:03`. */
fun formatTrackTime(ms: Long): String = formatClock(ms)

/** Spoken form for accessibility values: `7 minutes 42 seconds`. */
fun formatSpoken(ms: Long): String {
    val total = maxOf(0L, ms / 1000)
    val h = total / 3600
    val m = (total % 3600) / 60
    val s = total % 60
    val parts = mutableListOf<String>()
    if (h > 0) parts += "$h ${if (h == 1L) "hour" else "hours"}"
    if (m > 0) parts += "$m ${if (m == 1L) "minute" else "minutes"}"
    if (s > 0 || parts.isEmpty()) parts += "$s ${if (s == 1L) "second" else "seconds"}"
    return parts.joinToString(" ")
}

/** Whole percent of [durationMs] played, clamped to 0..100. */
fun formatPercent(positionMs: Long, durationMs: Long): Int {
    if (durationMs <= 0) return 0
    return Math.round(positionMs.toDouble() / durationMs * 100).toInt().coerceIn(0, 100)
}

/** `42%` text for a progress fraction (0..1) or a percent. */
fun percentText(percent: Int): String = "${percent.coerceIn(0, 100)}%"

/** `1.1 GB`, `340 MB`, `12 KB`. Decimal units, one decimal from GB up, as the web. */
fun formatBytes(bytes: Long): String {
    if (bytes <= 0) return "0 B"
    val units = listOf("B", "KB", "MB", "GB", "TB")
    var v = bytes.toDouble()
    var i = 0
    while (v >= 1000 && i < units.size - 1) {
        v /= 1000
        i++
    }
    val digits = if (i >= 3) 1 else 0
    return String.format(Locale.ROOT, "%.${digits}f %s", v, units[i])
}

/** `just now`, `5 min ago`, `3 h ago`, `2 d ago`, else a short date in [locale]. */
fun timeAgo(ts: Long, now: Long = System.currentTimeMillis(), locale: Locale = Locale.getDefault()): String {
    val diff = maxOf(0L, now - ts)
    val min = diff / 60_000
    if (min < 1) return "just now"
    if (min < 60) return "$min min ago"
    val h = min / 60
    if (h < 24) return "$h h ago"
    val d = h / 24
    if (d < 30) return "$d d ago"
    return DateFormat.getDateInstance(DateFormat.SHORT, locale).format(Date(ts))
}

/** `Good morning` before noon, `Good afternoon` before 18:00, else `Good evening`. [hour] is 0..23. */
fun greeting(hour: Int): String = when {
    hour < 12 -> "Good morning"
    hour < 18 -> "Good afternoon"
    else -> "Good evening"
}

/** `1 song`, `12 songs`. */
fun songCount(n: Int): String = "$n ${if (n == 1) "song" else "songs"}"

/** `1 track`, `9 tracks`. */
fun trackCount(n: Int): String = "$n ${if (n == 1) "track" else "tracks"}"

/** `1 album`, `3 albums`. */
fun albumCount(n: Int): String = "$n ${if (n == 1) "album" else "albums"}"

/** Album or playlist length: `47 min`, `1 hr 12 min`, `2 hr`. Under a minute: `45 sec`. */
fun formatAlbumLength(ms: Long): String {
    val total = maxOf(0L, secondsOf(ms))
    if (total < 60) return "$total sec"
    val mins = (total / 60.0).roundToLong()
    val h = mins / 60
    val m = mins % 60
    return when {
        h == 0L -> "$m min"
        m == 0L -> "$h hr"
        else -> "$h hr $m min"
    }
}

/** Album type word for the meta line; anything unknown reads `Album`. */
fun albumTypeWord(type: String?): String = when (type) {
    "compilation" -> "Compilation"
    "single" -> "Single"
    "ep" -> "EP"
    "other" -> "Release"
    else -> "Album"
}

/** First letter, upper-cased, for avatars. `?` when there is no name. */
fun initialOf(name: String?): String {
    val t = name?.trim().orEmpty()
    return if (t.isEmpty()) "?" else t.substring(0, 1).uppercase()
}

