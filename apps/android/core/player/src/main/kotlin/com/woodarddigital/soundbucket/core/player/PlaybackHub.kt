package com.woodarddigital.soundbucket.core.player

import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow

/** The book that is loaded: its timeline (files, chapters) for chapter-scoped scrubbing. */
data class BookInfo(val itemId: String, val timeline: BookTimeline)

/** "Continue from HH:MM:SS (other device)?" */
data class OtherDevicePrompt(val itemId: String, val positionMs: Long)

/** Shown while music continues into similar tracks. */
data class AutoplayBanner(val contextName: String)

/**
 * State the service pushes to the app. The service and the app share a process, so this is a plain singleton; the
 * transport state (position, play/pause, timeline) travels through the MediaSession as usual.
 */
@Singleton
class PlaybackHub @Inject constructor() {
    private val _sleep = MutableStateFlow(SleepState())
    val sleep: StateFlow<SleepState> = _sleep

    private val _error = MutableStateFlow<String?>(null)

    /** A playback failure to show with a Retry button, or null. */
    val error: StateFlow<String?> = _error

    private val _waiting = MutableStateFlow(false)

    /** Playback is paused until the network comes back (not an error: it resumes by itself). */
    val waitingForNetwork: StateFlow<Boolean> = _waiting

    private val _speed = MutableStateFlow(1f)
    val speed: StateFlow<Float> = _speed

    private val _book = MutableStateFlow<BookInfo?>(null)
    val book: StateFlow<BookInfo?> = _book

    private val _otherDevice = MutableStateFlow<OtherDevicePrompt?>(null)
    val otherDevice: StateFlow<OtherDevicePrompt?> = _otherDevice

    private val _autoplay = MutableStateFlow<AutoplayBanner?>(null)
    val autoplay: StateFlow<AutoplayBanner?> = _autoplay

    /** Short messages such as "Couldn't play X, skipped". */
    private val _notices = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val notices: SharedFlow<String> = _notices

    private val _skip = MutableStateFlow(SkipUiState())

    /** Skipping of the loaded episode: the segment to offer a Skip button for, and the Undo after an automatic skip. */
    val skip: StateFlow<SkipUiState> = _skip

    private val _serviceUp = MutableStateFlow(false)
    val serviceUp: StateFlow<Boolean> = _serviceUp

    internal fun setSleep(s: SleepState) { _sleep.value = s }
    internal fun setError(m: String?) { _error.value = m }
    internal fun setWaitingForNetwork(w: Boolean) { _waiting.value = w }
    internal fun setSpeed(v: Float) { _speed.value = v }
    internal fun setBook(b: BookInfo?) { _book.value = b }
    internal fun setOtherDevice(p: OtherDevicePrompt?) { _otherDevice.value = p }
    internal fun setAutoplay(b: AutoplayBanner?) { _autoplay.value = b }
    internal fun notice(message: String) { _notices.tryEmit(message) }
    internal fun setSkip(s: SkipUiState) { _skip.value = s }
    internal fun setServiceUp(up: Boolean) { _serviceUp.value = up }

    fun dismissOtherDevice() = setOtherDevice(null)
}
