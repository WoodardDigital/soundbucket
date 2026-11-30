package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.data.OutboxWriter
import com.woodarddigital.soundbucket.core.model.TargetType
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** A book or episode being tracked. [streamed] is false when it plays from a downloaded copy. */
data class SpokenTarget(val type: String, val id: String, val streamed: Boolean) {
    init {
        require(type == TargetType.BOOK || type == TargetType.EPISODE)
    }
}

/** What the tracker reads from the player. Called on the main thread. */
interface ProgressHost {
    val isPlaying: Boolean
    val positionMs: Long
    val durationMs: Long
}

/**
 * Saves a listening position for books and episodes (inventory 2.9, spec "Progress").
 *
 * - Room (and the coalesced outbox row) get a write every [localSaveMs] while playing, and on pause, seek, end and stop.
 * - The outbox is asked to flush to the server on pause, stop, end and every [flushMs] while playing. Frequent saves
 *   pass `requestFlush = false`, so they wait for the next flush.
 * - `listenedMs` is wall-clock playing time since the last write (not speed adjusted), reset after each write.
 * - `streamed` is `!downloaded`; `isFinished` is "within 30 s of the end", or the book ended.
 *
 * The only timer is one `delay` loop that runs while playing. A paused player runs nothing.
 */
class ProgressTracker(
    private val scope: CoroutineScope,
    private val writeScope: CoroutineScope,
    private val outbox: OutboxWriter,
    private val host: ProgressHost,
    private val now: () -> Long = System::currentTimeMillis,
    private val localSaveMs: Long = LOCAL_SAVE_MS,
    private val flushMs: Long = FLUSH_MS,
) {
    private var target: SpokenTarget? = null
    private var loop: Job? = null
    private var playing = false
    private var listenedMs = 0L
    private var playingSince = 0L
    private var lastSavedPosition = 0L
    private var playedSinceSave = false
    private var lastFlushAt = 0L
    private var ended = false
    private val writes = Mutex()

    val current: SpokenTarget? get() = target

    /** Starts tracking [t]. Call [stop] for the previous target first. */
    fun begin(t: SpokenTarget, startPositionMs: Long) {
        target = t
        listenedMs = 0
        lastSavedPosition = startPositionMs
        playedSinceSave = false
        ended = false
        lastFlushAt = now()
        playing = false
        if (host.isPlaying) startPlaying()
    }

    /** [flush] is false for a rebuffer or a brief focus loss, which are not a real pause. */
    fun onPlayingChanged(playing: Boolean, flush: Boolean = true) {
        if (target == null) return
        if (playing) {
            startPlaying()
        } else {
            save(flush = flush)
            stopLoop()
        }
    }

    /** A seek, chapter jump or skip. Saved at once; the flush waits for the next one. */
    fun onSeek() {
        if (target != null) save(flush = false)
    }

    /** The last file ended. */
    fun onEnded() {
        if (target == null) return
        ended = true
        save(flush = true)
        stopLoop()
    }

    /** Final save and flush (stop, switching targets, sign-out). Clears the target. */
    fun stop() {
        if (target == null) return
        save(flush = true)
        stopLoop()
        target = null
    }

    /** Writes a position now, for a mark-as-finished or a restart. */
    fun saveNow(flush: Boolean = true) = save(flush)

    private fun startPlaying() {
        playedSinceSave = true
        if (playing) return
        playing = true
        playingSince = now()
        loop = scope.launch {
            while (true) {
                delay(localSaveMs)
                val flush = now() - lastFlushAt >= flushMs
                save(flush)
            }
        }
    }

    private fun stopLoop() {
        loop?.cancel()
        loop = null
        playing = false
        playedSinceSave = false
    }

    private fun save(flush: Boolean) {
        val t = target ?: return
        val position = host.positionMs.coerceAtLeast(0)
        val duration = host.durationMs
        val t0 = now()
        var listened = listenedMs
        if (playing) listened += t0 - playingSince
        listenedMs = 0
        playingSince = t0
        // Never write while the length is unknown (the server needs durationMs > 0).
        if (duration <= 0) {
            listenedMs = listened
            return
        }
        // Idle guard: a loaded book that was never played must not rewrite its progress.
        if (!playedSinceSave && !ended && kotlin.math.abs(position - lastSavedPosition) < IDLE_MOVE_MS && listened == 0L) return
        playedSinceSave = playing
        lastSavedPosition = position
        if (flush) lastFlushAt = t0
        val finished = ended || BookTimeline.isFinished(position, duration)
        writeScope.launch {
            writes.withLock {
                outbox.enqueueProgress(
                    itemId = t.id,
                    targetType = t.type,
                    positionMs = if (ended) duration else position,
                    durationMs = duration,
                    isFinished = finished,
                    listenedMs = listened.takeIf { it > 0 },
                    streamed = t.streamed,
                    requestFlush = flush,
                )
            }
        }
    }

    companion object {
        const val LOCAL_SAVE_MS = 15_000L
        const val FLUSH_MS = 120_000L
        const val IDLE_MOVE_MS = 1_000L
    }
}
