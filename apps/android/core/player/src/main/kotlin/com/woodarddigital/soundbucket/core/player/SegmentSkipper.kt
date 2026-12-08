package com.woodarddigital.soundbucket.core.player

import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import com.woodarddigital.soundbucket.core.data.CachedSegments
import com.woodarddigital.soundbucket.core.data.SkipRepository
import com.woodarddigital.soundbucket.core.model.EpisodeSegment
import com.woodarddigital.soundbucket.core.model.SkipModes
import javax.inject.Inject
import kotlin.math.abs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/** The segment the position is inside, when the person should be offered a Skip button for it. */
data class ActiveSkip(val episodeId: String, val segmentId: String, val category: String, val endMs: Long)

/** The five-second "Skipped sponsor. Undo" after an automatic skip. */
data class SkipUndo(val episodeId: String, val segmentId: String, val category: String, val startMs: Long)

/** What the player screens and the notification show about skipping. */
data class SkipUiState(val active: ActiveSkip? = null, val undo: SkipUndo? = null)

/** What the skipper needs from a player: where it is, a seek, and a callback when playback passes a position. */
interface SkipHost {
    val positionMs: Long

    /** The loaded media's length, or <= 0 when not known yet. */
    val durationMs: Long

    fun seekTo(positionMs: Long)

    /** Calls [onReached] each time playback passes [positionMs] (again after a seek back), until cancelled. */
    fun scheduleAt(positionMs: Long, onReached: () -> Unit): Cancellable

    fun interface Cancellable {
        fun cancel()
    }
}

/** [SkipHost] on an ExoPlayer: positions are `PlayerMessage`s the playback loop delivers, so nothing polls or holds a timer. */
@UnstableApi
class ExoSkipHost(private val exo: ExoPlayer) : SkipHost {
    override val positionMs: Long get() = exo.currentPosition
    override val durationMs: Long get() = exo.duration.takeIf { it != C.TIME_UNSET } ?: 0L
    override fun seekTo(positionMs: Long) = exo.seekTo(positionMs)

    override fun scheduleAt(positionMs: Long, onReached: () -> Unit): SkipHost.Cancellable {
        val message = exo.createMessage { _, _ -> onReached() }
            .setLooper(Looper.getMainLooper())
            .setPosition(exo.currentMediaItemIndex, positionMs)
            .setDeleteAfterDelivery(false)
            .send()
        return SkipHost.Cancellable { message.cancel() }
    }
}

/**
 * Skipping for one episode (YOUTUBE-ADSKIP-SPEC 7.1 and 7.3), kept in the playback service so it works with the screen off,
 * on Bluetooth and Android Auto, and for downloads. Main thread only.
 *
 * - `auto`: when playback reaches a segment's start, seek to its end and offer "Undo" for [undoMs].
 * - `button`: while the position is inside a segment, [SkipUiState.active] names it; [skipActive] seeks to its end. With no
 *   screen to show it, nothing happens (a button segment is never skipped on its own).
 * - A person who seeks into a segment is not skipped out of it: auto skipping resumes once the position leaves it. The
 *   Skip button still shows meanwhile.
 * - Undo seeks back to the segment's start and lets that segment play for the rest of this playback.
 * - A segment ending within a second of the end seeks to the end, so the episode finishes the usual way.
 */
class SegmentSkipper(
    private val host: SkipHost,
    private val scope: CoroutineScope,
    private val publish: (SkipUiState) -> Unit,
    private val undoMs: Long = UNDO_MS,
) {
    private var episodeId: String? = null
    private var segments: List<EpisodeSegment> = emptyList()
    private var knownDurationMs = 0L
    private val allowed = HashSet<String>()
    private val enteredBySeek = HashSet<String>()
    private var seeked = false
    private var internalTarget: Long? = null
    private var handles: List<SkipHost.Cancellable> = emptyList()
    private var undo: SkipUndo? = null
    private var undoJob: Job? = null
    private var active: ActiveSkip? = null

    /** A new episode is loaded: forget everything about the last one. */
    fun load(episodeId: String, durationMs: Long) {
        clear()
        this.episodeId = episodeId
        knownDurationMs = durationMs
    }

    fun clear() {
        handles.forEach { it.cancel() }
        handles = emptyList()
        segments = emptyList()
        allowed.clear()
        enteredBySeek.clear()
        seeked = false
        internalTarget = null
        undoJob?.cancel()
        undoJob = null
        undo = null
        active = null
        episodeId = null
        publish(SkipUiState())
    }

    /** The segments that apply to what is loaded (already filtered by file id). An empty list switches skipping off. */
    fun setSegments(forEpisode: String, list: List<EpisodeSegment>, durationMs: Long?) {
        if (forEpisode != episodeId) return
        handles.forEach { it.cancel() }
        handles = emptyList()
        if (durationMs != null && durationMs > 0 && knownDurationMs <= 0) knownDurationMs = durationMs
        segments = list.filter { it.endMs > it.startMs && it.startMs >= 0 && it.action != SkipModes.OFF }.sortedBy { it.startMs }
        val ids = segments.mapTo(HashSet()) { it.id }
        allowed.retainAll(ids)
        enteredBySeek.retainAll(ids)
        val dur = duration()
        handles = segments.flatMap { s ->
            buildList {
                add(host.scheduleAt(s.startMs) { onStart(s.id) })
                if (dur <= 0 || s.endMs < dur) add(host.scheduleAt(s.endMs) { refresh() })
            }
        }
        val pos = host.positionMs
        val inside = segments.filter { pos >= it.startMs && pos < it.endMs }
        if (seeked) {
            // The person put the position here before the ranges arrived.
            inside.forEach { enteredBySeek += it.id }
        } else {
            // Normal play (or a resume) is already inside an auto segment, because the ranges were slow to arrive.
            inside.firstOrNull { it.action == SkipModes.AUTO && it.id !in allowed }?.let { autoSkip(it) }
        }
        refresh()
    }

    /** The person (or a media button) moved the position; engine-made seeks are told apart by their target. */
    fun onSeek(newPositionMs: Long) {
        val target = internalTarget
        if (target != null && abs(target - newPositionMs) < INTERNAL_SLACK_MS) {
            internalTarget = null
            refresh()
            return
        }
        seeked = true
        segments.filter { newPositionMs >= it.startMs && newPositionMs < it.endMs }.forEach { enteredBySeek += it.id }
        refresh()
    }

    /** The Skip button, from the screen or the notification. */
    fun skipActive() {
        val a = active ?: return
        val s = segments.firstOrNull { it.id == a.segmentId } ?: return
        seek(targetOf(s))
    }

    /** The Undo after an automatic skip. */
    fun undoLast() {
        val u = undo ?: return
        allowed += u.segmentId
        undo = null
        undoJob?.cancel()
        seek(u.startMs)
        refresh()
    }

    private fun onStart(id: String) {
        val s = segments.firstOrNull { it.id == id } ?: return
        if (s.action == SkipModes.AUTO && s.id !in allowed && s.id !in enteredBySeek) autoSkip(s)
        refresh()
    }

    private fun autoSkip(s: EpisodeSegment) {
        seek(targetOf(s))
        val u = SkipUndo(episodeId.orEmpty(), s.id, s.category, s.startMs)
        undo = u
        undoJob?.cancel()
        undoJob = scope.launch {
            delay(undoMs)
            if (undo?.segmentId == u.segmentId) {
                undo = null
                emit()
            }
        }
    }

    private fun seek(target: Long) {
        internalTarget = target
        host.seekTo(target)
    }

    private fun duration(): Long = host.durationMs.takeIf { it > 0 } ?: knownDurationMs

    private fun targetOf(s: EpisodeSegment): Long {
        val dur = duration()
        return if (dur > 0 && s.endMs >= dur - END_SLACK_MS) dur else s.endMs
    }

    /** Recomputes which segment the position is inside and publishes the result when it changed. */
    private fun refresh() {
        val pos = host.positionMs
        enteredBySeek.retainAll { id -> segments.any { it.id == id && pos >= it.startMs && pos < it.endMs } }
        val shown = segments.firstOrNull {
            pos >= it.startMs && pos < it.endMs && (it.action == SkipModes.BUTTON || it.id in enteredBySeek || it.id in allowed)
        }
        active = shown?.let { ActiveSkip(episodeId.orEmpty(), it.id, it.category, targetOf(it)) }
        emit()
    }

    private fun emit() = publish(SkipUiState(active, undo))

    companion object {
        const val UNDO_MS = 5_000L
        private const val END_SLACK_MS = 1_000L
        private const val INTERNAL_SLACK_MS = 50L
    }
}

/** What the engine needs to learn the segments of an episode (stored copy plus a refresh) and when the member's modes change. */
interface SegmentSource {
    fun observe(episodeId: String): Flow<CachedSegments?>
    suspend fun refresh(episodeId: String)

    /** Emits after the member changes a skip mode, so the segments' actions have to be fetched again. */
    fun modeChanges(): Flow<Unit>
}

class RepositorySegmentSource @Inject constructor(private val repo: SkipRepository) : SegmentSource {
    override fun observe(episodeId: String) = repo.observeSegments(episodeId)
    override suspend fun refresh(episodeId: String) { repo.refreshSegments(episodeId) }
    override fun modeChanges(): Flow<Unit> = repo.observePrefs().distinctUntilChanged().drop(1).map { }
}
