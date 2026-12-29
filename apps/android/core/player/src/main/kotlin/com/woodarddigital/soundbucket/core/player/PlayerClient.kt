package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.model.TrackSummary
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.MutableSharedFlow

/**
 * What the app UI uses to play things and to read player state. The real one ([MediaControllerPlayerClient]) talks to
 * the MediaSession; screens and tests can use [NoopPlayerClient] or a fake.
 */
interface PlayerClient {
    val state: StateFlow<PlayerState>

    /** Short messages ("Couldn't play X, skipped"). */
    val notices: SharedFlow<String>

    /** "Continue from HH:MM:SS (other device)?" */
    val otherDevice: StateFlow<OtherDevicePrompt?>

    /** Skipping of the loaded episode: the Skip button to show, and the Undo after an automatic skip. */
    val skip: StateFlow<SkipUiState> get() = NoSkip

    /** Skips the segment the position is inside (the Skip button). */
    fun skipSegment() = Unit

    /** Goes back to where the last automatic skip started and lets that segment play. */
    fun undoSkip() = Unit

    /** Connects to the player service (starting it) and, when nothing is loaded, restores the last item paused. */
    fun connect()

    /** The current position in ms (whole-book for a book). Cheap; call it from a ticker while visible. */
    fun positionMs(): Long

    fun playBook(itemId: String, autoplay: Boolean = true, startMs: Long? = null)
    fun playEpisode(episodeId: String, autoplay: Boolean = true, startMs: Long? = null)

    /**
     * Plays [tracks] as a queue from [context]. [startTrackId] picks the first song; [shuffle] and [repeat] null keep the
     * saved mode. A [repeat] given here is saved as the music mode, as if it had been set from the player.
     */
    fun playTracks(tracks: List<TrackSummary>, context: QueueContext, startTrackId: String? = null, shuffle: Boolean? = null, repeat: RepeatChoice? = null)
    fun playNext(tracks: List<TrackSummary>)
    fun addToQueue(tracks: List<TrackSummary>)
    fun jumpTo(queueIndex: Int)
    fun removeFromQueue(queueIndex: Int)
    fun moveInQueue(from: Int, to: Int)
    fun startRadio(seed: RadioSeed)
    fun stopAutoplay()

    fun play()
    fun pause()
    fun toggle()
    fun seekTo(positionMs: Long)
    fun skipBack()
    fun skipForward()
    fun previous()
    fun next()
    fun previousChapter()
    fun nextChapter()
    fun setSpeed(speed: Float)
    fun setSleep(mode: SleepMode)
    fun toggleShuffle()
    fun cycleRepeat()
    fun retry()
    fun dismissOtherDevice()

    /** Marks an episode played (position = its length, finished) or unplayed (0), through the outbox. */
    fun markEpisodePlayed(episodeId: String, durationMs: Long, played: Boolean)

    /** Sign-out: stops, empties the queue and forgets cached stream URLs and the saved music session. */
    fun unload()

    /** Adds a bookmark at the current position of the loaded book (through the outbox). Returns its id, or null. */
    fun addBookmark(note: String = ""): String?
}

private val NoSkip: StateFlow<SkipUiState> = MutableStateFlow(SkipUiState()).asStateFlow()

/** Does nothing and shows nothing. The default for screens that have no player behind them (tests, previews). */
object NoopPlayerClient : PlayerClient {
    override val state: StateFlow<PlayerState> = MutableStateFlow(PlayerState()).asStateFlow()
    override val notices: SharedFlow<String> = MutableSharedFlow()
    override val otherDevice: StateFlow<OtherDevicePrompt?> = MutableStateFlow<OtherDevicePrompt?>(null).asStateFlow()
    override fun connect() = Unit
    override fun positionMs() = 0L
    override fun playBook(itemId: String, autoplay: Boolean, startMs: Long?) = Unit
    override fun playEpisode(episodeId: String, autoplay: Boolean, startMs: Long?) = Unit
    override fun playTracks(tracks: List<TrackSummary>, context: QueueContext, startTrackId: String?, shuffle: Boolean?, repeat: RepeatChoice?) = Unit
    override fun playNext(tracks: List<TrackSummary>) = Unit
    override fun addToQueue(tracks: List<TrackSummary>) = Unit
    override fun jumpTo(queueIndex: Int) = Unit
    override fun removeFromQueue(queueIndex: Int) = Unit
    override fun moveInQueue(from: Int, to: Int) = Unit
    override fun startRadio(seed: RadioSeed) = Unit
    override fun stopAutoplay() = Unit
    override fun play() = Unit
    override fun pause() = Unit
    override fun toggle() = Unit
    override fun seekTo(positionMs: Long) = Unit
    override fun skipBack() = Unit
    override fun skipForward() = Unit
    override fun previous() = Unit
    override fun next() = Unit
    override fun previousChapter() = Unit
    override fun nextChapter() = Unit
    override fun setSpeed(speed: Float) = Unit
    override fun setSleep(mode: SleepMode) = Unit
    override fun toggleShuffle() = Unit
    override fun cycleRepeat() = Unit
    override fun retry() = Unit
    override fun dismissOtherDevice() = Unit
    override fun markEpisodePlayed(episodeId: String, durationMs: Long, played: Boolean) = Unit
    override fun unload() = Unit
    override fun addBookmark(note: String): String? = null
}
