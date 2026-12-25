package com.woodarddigital.soundbucket.shares

import com.woodarddigital.soundbucket.core.model.ShareKinds
import com.woodarddigital.soundbucket.core.model.ShareLimits
import kotlin.math.roundToLong

/** What a share can be of. [wire] is the `kind` the server takes. */
enum class ShareKind(val wire: String, val spoken: Boolean, val noun: String) {
    Track(ShareKinds.TRACK, false, "songs"),
    Episode(ShareKinds.EPISODE, true, "episodes"),
    Book(ShareKinds.BOOK, true, "audiobooks"),
    Sermon(ShareKinds.SERMON, true, "sermons"),

    /** A whole playlist: no range; each song plays up to the music cap. */
    Playlist(ShareKinds.PLAYLIST, false, "playlists");

    /** The longest clip of this kind under [limits]. */
    fun capMs(limits: ShareLimits): Long = if (spoken) limits.maxSpokenMs else limits.maxMusicMs

    /** The clip length a new selection starts with: 30 s of a song, 60 s of anything spoken. */
    val defaultLengthMs: Long get() = if (spoken) 60_000 else 30_000
}

/**
 * The range picker's rules, as plain values (the web sheet follows the same text, SHARES-SPEC 7 and 8).
 *
 * The selection is [startMs] to [endMs] in the whole item. It is never shorter than [minMs] nor longer than [capMs],
 * and moving one handle pushes the other along. The slider's window ([windowMs]) is [WINDOW_MS] (10 minutes), or the
 * cap when that is longer, so a clip can always reach its cap. An item up to the window is picked on one slider that
 * spans all of it; a longer item is picked inside the window, which [moveWindow] slides over an overview bar (the
 * selection moves with it). Handles stay inside the window, which always holds the whole selection because the cap
 * is never larger than the window.
 *
 * Every operation returns a new, valid value; one that cannot change anything returns an equal one (so a nudge button
 * can be disabled by comparing).
 */
data class ShareRange(
    val durationMs: Long,
    val minMs: Long,
    val capMs: Long,
    val startMs: Long,
    val endMs: Long,
    val windowStartMs: Long = 0,
) {
    /** The span of the slider on a long item: ten minutes, or the cap when that is longer. */
    val windowMs: Long get() = maxOf(WINDOW_MS, capMs)

    /** True for an item longer than the window: the overview bar and the sliding window are shown. */
    val windowed: Boolean get() = durationMs > windowMs

    /** What the slider spans: all of a short item, else the window. */
    val sliderStartMs: Long get() = windowStartMs
    val sliderEndMs: Long get() = if (windowed) minOf(windowStartMs + windowMs, durationMs) else durationMs

    val lengthMs: Long get() = endMs - startMs

    /** False when the item is shorter than the shortest clip: there is nothing to share. */
    val shareable: Boolean get() = durationMs >= minMs

    fun setStart(rawMs: Long): ShareRange {
        if (!shareable) return this
        val lo = sliderStartMs
        val hi = sliderEndMs
        val s = rawMs.coerceIn(lo, hi - minMs)
        var e = endMs
        if (e - s < minMs) e = s + minMs
        if (e - s > capMs) e = s + capMs
        return copy(startMs = s, endMs = e.coerceAtMost(hi))
    }

    fun setEnd(rawMs: Long): ShareRange {
        if (!shareable) return this
        val lo = sliderStartMs
        val hi = sliderEndMs
        val e = rawMs.coerceIn(lo + minMs, hi)
        var s = startMs
        if (e - s < minMs) s = e - minMs
        if (e - s > capMs) s = e - capMs
        return copy(startMs = s.coerceAtLeast(lo), endMs = e)
    }

    fun nudgeStart(deltaMs: Long): ShareRange = setStart(startMs + deltaMs)
    fun nudgeEnd(deltaMs: Long): ShareRange = setEnd(endMs + deltaMs)

    /** A handle dragged on the slider: whole seconds, except that the end of the item itself is reachable. */
    fun dragStart(rawMs: Float): ShareRange = setStart(snap(rawMs))
    fun dragEnd(rawMs: Float): ShareRange = setEnd(snap(rawMs))

    private fun snap(rawMs: Float): Long {
        if (rawMs >= sliderEndMs) return sliderEndMs
        return ((rawMs / 1000f).roundToLong() * 1000).coerceIn(sliderStartMs, sliderEndMs)
    }

    /** Slides the window so it starts at [newStartMs] (kept inside the item); the selection moves by the same amount. */
    fun moveWindow(newStartMs: Long): ShareRange {
        if (!windowed) return this
        val ws = newStartMs.coerceIn(0, durationMs - windowMs)
        val delta = ws - windowStartMs
        return copy(windowStartMs = ws, startMs = startMs + delta, endMs = endMs + delta)
    }

    /** "Start at current position": the selection keeps its length and starts at [positionMs] (or as late as it fits). */
    fun startAt(positionMs: Long): ShareRange {
        if (!shareable) return this
        val len = lengthMs
        val s = positionMs.coerceIn(0, (durationMs - len).coerceAtLeast(0))
        return copy(startMs = s, endMs = s + len).withWindowAround()
    }

    /** Shifts the window, when the item needs one, so that it holds the selection. */
    private fun withWindowAround(): ShareRange {
        if (!windowed) return this
        if (startMs >= windowStartMs && endMs <= windowStartMs + windowMs) return this
        val ws = (startMs - (windowMs - lengthMs) / 2).coerceIn(0, durationMs - windowMs)
        return copy(windowStartMs = ws)
    }

    companion object {
        const val WINDOW_MS = 600_000L

        /**
         * The selection a new sheet opens with: [defaultLengthMs] long (30 s for a song, 60 s for speech, cut to the cap and
         * to the item), starting at [positionMs] when this item is the one the player has loaded, else at 0. A start too
         * close to the end moves earlier so the whole default length fits. The window starts at 0, and is centred on the selection when
         * a long item's selection lies beyond it.
         */
        fun initial(durationMs: Long, limits: ShareLimits, kind: ShareKind, positionMs: Long? = null): ShareRange {
            val min = limits.minMs
            val cap = kind.capMs(limits)
            val d = durationMs.coerceAtLeast(0)
            val len = minOf(kind.defaultLengthMs, cap, d)
            val s = (positionMs ?: 0L).coerceIn(0, (d - len).coerceAtLeast(0))
            val base = ShareRange(d, min, cap, s, s + len)
            return base.copy(windowStartMs = 0).withWindowAround()
        }
    }
}
