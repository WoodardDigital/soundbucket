package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.data.OutboxWriter
import kotlin.math.min
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** Where a track was played from, as the server's play history wants it (`album|playlist|liked|radio`, else null). */
data class PlayContext(val type: String?, val id: String?) {
    companion object {
        val None = PlayContext(null, null)

        /** Only these context types are recorded; a genre, artist or search queue has no history context. */
        fun of(type: String?, id: String?): PlayContext = when (type) {
            "album", "playlist", "radio" -> PlayContext(type, id)
            "liked" -> PlayContext("liked", id ?: "liked")
            else -> None
        }
    }
}

/**
 * Reports music plays (inventory 2.8). A play is recorded once per track start when the accumulated playing time
 * reaches `min(minPlayMs, 50% of the track)`: [minPlayMs] is `playMinSeconds` from `GET /api/me` when the server sends
 * it (S3), else the web's 30 s. Pausing stops the clock, a seek does not change it, a repeat-one loop is a new play.
 * Plays go through the outbox with a client id, so a replay is safe.
 */
class PlayTracker(
    private val writeScope: CoroutineScope,
    private val outbox: OutboxWriter,
    private val now: () -> Long = System::currentTimeMillis,
) {
    /** Minimum listening time in ms, from `playMinSeconds`. Set by the service when `GET /api/me` is known. */
    @Volatile
    var minPlayMs: Long = DEFAULT_MIN_PLAY_MS

    private var trackId: String? = null
    private var durationMs = 0L
    private var context = PlayContext.None
    private var startedAt = 0L
    private var listenedMs = 0L
    private var playingSince = -1L
    private var streamed = true

    /** Closes the previous track (recording it if it qualifies) and starts [id]. */
    fun begin(id: String, durationMs: Long, context: PlayContext, streamed: Boolean, playing: Boolean) {
        finish()
        trackId = id
        this.durationMs = durationMs
        this.context = context
        this.streamed = streamed
        startedAt = now()
        listenedMs = 0
        playingSince = if (playing) now() else -1
    }

    fun onPlayingChanged(playing: Boolean) {
        if (trackId == null) return
        if (playing && playingSince < 0) playingSince = now()
        if (!playing && playingSince >= 0) {
            listenedMs += now() - playingSince
            playingSince = -1
        }
    }

    /** Closes the current track. Records a play if it was heard long enough. */
    fun finish() {
        val id = trackId ?: return
        if (playingSince >= 0) listenedMs += now() - playingSince
        val listened = listenedMs.coerceAtMost(MAX_LISTENED_MS)
        val threshold = if (durationMs > 0) min(minPlayMs, durationMs / 2) else minPlayMs
        val ctx = context
        val start = startedAt
        val streamedFlag = streamed
        trackId = null
        playingSince = -1
        listenedMs = 0
        if (listened < threshold) return
        writeScope.launch {
            outbox.enqueuePlay(id, ctx.type, ctx.id, startedAt = start, listenedMs = listened, streamed = streamedFlag)
        }
    }

    companion object {
        const val DEFAULT_MIN_PLAY_MS = 30_000L
        const val MAX_LISTENED_MS = 6 * 60 * 60 * 1000L
    }
}
