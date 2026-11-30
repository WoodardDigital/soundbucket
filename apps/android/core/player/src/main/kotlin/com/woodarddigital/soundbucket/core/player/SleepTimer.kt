package com.woodarddigital.soundbucket.core.player

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

sealed interface SleepMode {
    data object Off : SleepMode
    data class Minutes(val minutes: Int) : SleepMode
    data object EndOfChapter : SleepMode
}

/**
 * [remainingMs] counts playing time only and is the value at [updatedAt]; while [running] the UI subtracts the time
 * since. It is null for [SleepMode.Off] and for end-of-chapter with a known chapter end.
 */
data class SleepState(
    val mode: SleepMode = SleepMode.Off,
    val remainingMs: Long? = null,
    val updatedAt: Long = 0,
    val running: Boolean = false,
)

/** What the timer needs from the player. [volume] is 0..1. */
interface SleepHost {
    val isPlaying: Boolean
    val positionMs: Long
    val speed: Float
    var volume: Float
    fun pause()
}

/**
 * The sleep timer (web: `ctl:16-81`, `eng:649-692`). Timed modes count only playing time. End of chapter fires 250 ms
 * before the chapter ends; with no chapters it is 30 minutes. Firing fades the volume out linearly over 2 s in 20
 * steps, then pauses and restores the volume.
 *
 * No timer ticks while the player is paused: one `delay` is scheduled for the exact moment, and it is cancelled on
 * pause and seek. Nothing wakes the device once the timer is off.
 */
class SleepTimer(
    private val scope: CoroutineScope,
    private val host: SleepHost,
    private val chapterEndAt: () -> Long?,
    private val now: () -> Long = System::currentTimeMillis,
    private val fade: Boolean = true,
) {
    private val _state = MutableStateFlow(SleepState())
    val state: StateFlow<SleepState> = _state

    private var job: Job? = null
    private var remainingMs = 0L
    private var runningSince = 0L

    fun set(mode: SleepMode) {
        cancelJob()
        host.volume = 1f
        when (mode) {
            SleepMode.Off -> _state.value = SleepState()
            is SleepMode.Minutes -> arm(mode, mode.minutes * 60_000L)
            SleepMode.EndOfChapter ->
                if (chapterEndAt() == null) arm(mode, FALLBACK_MS) else {
                    remainingMs = -1
                    _state.value = SleepState(mode, null, now(), host.isPlaying)
                    if (host.isPlaying) scheduleChapterEnd()
                }
        }
    }

    private fun arm(mode: SleepMode, ms: Long) {
        remainingMs = ms
        _state.value = SleepState(mode, ms, now(), host.isPlaying)
        if (host.isPlaying) scheduleTimed()
    }

    fun cancel() = set(SleepMode.Off)

    /** Call when the player starts or stops playing. */
    fun onPlayingChanged(playing: Boolean) {
        val s = _state.value
        if (s.mode == SleepMode.Off) return
        if (playing) {
            if (job?.isActive == true) return
            if (remainingMs >= 0) scheduleTimed() else scheduleChapterEnd()
            _state.value = s.copy(updatedAt = now(), running = true)
        } else {
            if (remainingMs >= 0 && job?.isActive == true) remainingMs = (remainingMs - (now() - runningSince)).coerceAtLeast(0)
            cancelJob()
            _state.value = s.copy(remainingMs = remainingMs.takeIf { it >= 0 }, updatedAt = now(), running = false)
        }
    }

    /** Call after a seek or a speed change: an end-of-chapter wait is measured from the position. */
    fun onPositionChanged() {
        if (_state.value.mode == SleepMode.EndOfChapter && remainingMs < 0 && host.isPlaying) {
            cancelJob()
            scheduleChapterEnd()
        }
    }

    private fun scheduleTimed() {
        runningSince = now()
        job = scope.launch {
            delay(remainingMs)
            fire()
        }
    }

    private fun scheduleChapterEnd() {
        job = scope.launch {
            while (true) {
                val end = chapterEndAt() ?: break
                val leftMs = ((end - END_MARGIN_MS - host.positionMs) / host.speed.coerceAtLeast(0.1f)).toLong()
                if (leftMs <= 0) break
                delay(leftMs)
            }
            fire()
        }
    }

    private suspend fun fire() {
        _state.value = _state.value.copy(remainingMs = 0, running = false)
        if (fade) {
            for (step in 1..FADE_STEPS) {
                host.volume = 1f - step / FADE_STEPS.toFloat()
                delay(FADE_MS / FADE_STEPS)
            }
        }
        host.pause()
        host.volume = 1f
        remainingMs = 0
        _state.value = SleepState()
    }

    private fun cancelJob() {
        job?.cancel()
        job = null
    }

    companion object {
        const val FALLBACK_MS = 30 * 60_000L
        const val END_MARGIN_MS = 250L
        const val FADE_MS = 2_000L
        const val FADE_STEPS = 20
    }
}
