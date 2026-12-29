package com.woodarddigital.soundbucket.core.player

import android.content.ComponentName
import android.content.Context
import android.os.Bundle
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaController
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionToken
import com.google.common.util.concurrent.MoreExecutors
import com.woodarddigital.soundbucket.core.data.OutboxWriter
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.player.auto.CoverUris
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.launch

/**
 * The app's connection to the player service through a [MediaController]. One per process.
 *
 * The controller is released when the app goes to the background and nothing is playing, so an idle app holds no
 * service binding (and the service can stop); it reconnects, and restores the last item paused, when the app returns.
 */
@UnstableApi
@Singleton
class MediaControllerPlayerClient @Inject constructor(
    @ApplicationContext private val context: Context,
    private val hub: PlaybackHub,
    private val settings: PlayerSettings,
    private val outbox: OutboxWriter,
    private val resolver: StreamResolver,
    private val sessionEvents: com.woodarddigital.soundbucket.core.network.SessionEvents,
) : PlayerClient {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val covers = CoverUris(CoverUris.authorityOf(context.packageName))
    private var controller: MediaController? = null
    private var connecting = false
    private val snapshot = MutableStateFlow(PlayerState())
    private var epoch = 0

    override val state: StateFlow<PlayerState> = combine(
        snapshot, hub.sleep, hub.error, hub.speed, hub.book,
    ) { s, sleep, error, speed, book ->
        s.copy(sleep = sleep, error = error, speed = if (s.kind == PlayKind.Track) 1f else speed, book = if (s.kind == PlayKind.Book) book?.timeline else null)
    }.combine(hub.autoplay) { s, autoplay -> s.copy(autoplay = autoplay) }
        .combine(hub.waitingForNetwork) { s, waiting -> s.copy(waitingForNetwork = waiting) }
        .stateIn(scope, SharingStarted.Eagerly, PlayerState())

    override val notices: SharedFlow<String> = hub.notices
    override val otherDevice: StateFlow<OtherDevicePrompt?> = hub.otherDevice
    override val skip: StateFlow<SkipUiState> = hub.skip

    private val listener = object : Player.Listener {
        override fun onEvents(player: Player, events: Player.Events) {
            if (events.contains(Player.EVENT_POSITION_DISCONTINUITY)) epoch++
            rebuild()
        }
    }

    private val lifecycle = object : DefaultLifecycleObserver {
        override fun onStart(owner: LifecycleOwner) = connect()
        override fun onStop(owner: LifecycleOwner) {
            val c = controller ?: return
            if (!c.playWhenReady) releaseController()
        }
    }

    init {
        scope.launch { ProcessLifecycleOwner.get().lifecycle.addObserver(lifecycle) }
        // A 401 signs the user out: stop playing, forget the queue and the cached stream URLs (the web's player.unload()).
        scope.launch {
            sessionEvents.events.collect { e ->
                if (e == com.woodarddigital.soundbucket.core.network.SessionEvent.Unauthorized) unload()
            }
        }
    }

    override fun connect() {
        if (controller != null || connecting) return
        connecting = true
        val token = SessionToken(context, ComponentName(context, PlaybackService::class.java))
        val future = MediaController.Builder(context, token).buildAsync()
        future.addListener({
            connecting = false
            val c = runCatching { future.get() }.getOrNull() ?: return@addListener
            controller = c
            c.addListener(listener)
            rebuild()
            if (c.mediaItemCount == 0) send(PlayerCommands.RESTORE_LAST, Bundle.EMPTY)
        }, MoreExecutors.directExecutor())
    }

    private fun releaseController() {
        controller?.removeListener(listener)
        controller?.release()
        controller = null
        snapshot.value = PlayerState()
    }

    /** Runs [block] once the controller exists (connecting it if needed). */
    private fun withController(block: (MediaController) -> Unit) {
        val c = controller
        if (c != null) return block(c)
        connect()
        scope.launch {
            repeat(50) {
                controller?.let { return@launch block(it) }
                kotlinx.coroutines.delay(100)
            }
        }
    }

    private fun send(command: SessionCommand, args: Bundle) {
        withController { it.sendCustomCommand(command, args) }
    }

    override fun positionMs(): Long = controller?.currentPosition?.coerceAtLeast(0) ?: 0

    // --- state ------------------------------------------------------------------------------------------------

    private fun rebuild() {
        val c = controller ?: return
        val item = c.currentMediaItem
        val kind = Extras.kind(item)
        val e = item?.mediaMetadata?.extras
        val duration = c.duration.takeIf { it != C.TIME_UNSET && it > 0 } ?: e?.getLong(Extras.DURATION_MS) ?: 0
        val music = kind == PlayKind.Track
        val queue = if (music) (0 until c.mediaItemCount).map { entry(it, c.getMediaItemAt(it)) } else emptyList()
        val upNext = if (music) upNext(c) else emptyList()
        snapshot.value = PlayerState(
            connected = true,
            kind = kind,
            mediaId = item?.mediaId,
            title = item?.mediaMetadata?.title?.toString().orEmpty(),
            subtitle = item?.mediaMetadata?.artist?.toString().orEmpty(),
            album = item?.mediaMetadata?.albumTitle?.toString().orEmpty(),
            coverId = e?.getString(Extras.COVER_ID),
            coverHash = e?.getString(Extras.COVER_HASH),
            isPlaying = c.isPlaying,
            buffering = c.playbackState == Player.STATE_BUFFERING && c.playWhenReady,
            durationMs = duration,
            bookId = e?.getString(Extras.BOOK_ID),
            podcastId = e?.getString(Extras.PODCAST_ID),
            trackId = e?.getString(Extras.TRACK_ID),
            albumId = e?.getString(Extras.ALBUM_ID),
            artistId = e?.getString(Extras.ARTIST_ID)?.takeIf { it.isNotEmpty() },
            shuffle = c.shuffleModeEnabled,
            repeat = when (c.repeatMode) { Player.REPEAT_MODE_ALL -> RepeatChoice.All; Player.REPEAT_MODE_ONE -> RepeatChoice.One; else -> RepeatChoice.Off },
            context = Extras.context(item),
            queue = queue,
            queueIndex = if (music) c.currentMediaItemIndex else -1,
            upNext = upNext,
            hasPrevious = c.hasPreviousMediaItem() || kind == PlayKind.Track,
            hasNext = c.hasNextMediaItem(),
            positionEpoch = epoch,
        )
    }

    private fun entry(i: Int, item: MediaItem): QueueEntry {
        val x = item.mediaMetadata.extras
        return QueueEntry(
            index = i,
            mediaId = item.mediaId,
            trackId = x?.getString(Extras.TRACK_ID) ?: item.mediaId,
            title = item.mediaMetadata.title?.toString().orEmpty(),
            artist = item.mediaMetadata.artist?.toString().orEmpty(),
            albumId = x?.getString(Extras.ALBUM_ID).orEmpty(),
            coverHash = x?.getString(Extras.COVER_HASH),
            durationMs = x?.getLong(Extras.DURATION_MS) ?: 0,
        )
    }

    private fun upNext(c: MediaController): List<QueueEntry> {
        val t = c.currentTimeline
        if (t.isEmpty) return emptyList()
        val out = ArrayList<QueueEntry>()
        var i = t.getNextWindowIndex(c.currentMediaItemIndex, Player.REPEAT_MODE_OFF, c.shuffleModeEnabled)
        while (i != C.INDEX_UNSET) {
            out += entry(i, c.getMediaItemAt(i))
            i = t.getNextWindowIndex(i, Player.REPEAT_MODE_OFF, c.shuffleModeEnabled)
        }
        return out
    }

    // --- play things --------------------------------------------------------------------------------------------

    override fun playBook(itemId: String, autoplay: Boolean, startMs: Long?) = send(PlayerCommands.PLAY_BOOK, PlayerCommands.play(itemId, autoplay, startMs))

    override fun playEpisode(episodeId: String, autoplay: Boolean, startMs: Long?) = send(PlayerCommands.PLAY_EPISODE, PlayerCommands.play(episodeId, autoplay, startMs))

    override fun playTracks(tracks: List<TrackSummary>, context: QueueContext, startTrackId: String?, shuffle: Boolean?, repeat: RepeatChoice?) {
        if (tracks.isEmpty()) return
        scope.launch {
            val shuffleOn = shuffle ?: settings.musicShuffle.first()
            val mode = repeat ?: settings.musicRepeat.first()
            val items = tracks.map { trackMediaItem(it, context, covers = covers) }
            val start = startTrackId?.let { id -> tracks.indexOfFirst { it.id == id }.takeIf { it >= 0 } }
                ?: if (shuffleOn) tracks.indices.random() else 0
            // An asked-for repeat is saved now: the engine only saves a mode change while a song is loaded.
            if (repeat != null) settings.setMusicModes(shuffleOn, mode)
            withController { c ->
                // Items first: the service marks the queue as replaced there, so a late session restore cannot undo the modes.
                c.setMediaItems(items, start, 0)
                c.shuffleModeEnabled = shuffleOn
                c.repeatMode = when (mode) { RepeatChoice.All -> Player.REPEAT_MODE_ALL; RepeatChoice.One -> Player.REPEAT_MODE_ONE; RepeatChoice.Off -> Player.REPEAT_MODE_OFF }
                c.setPlaybackParameters(PlaybackParameters(1f))
                c.prepare()
                c.play()
            }
        }
    }

    private fun queueContext(c: MediaController): QueueContext = Extras.context(c.currentMediaItem) ?: QueueContext("tracks")

    override fun playNext(tracks: List<TrackSummary>) = withController { c ->
        if (Extras.kind(c.currentMediaItem) != PlayKind.Track) return@withController playTracks(tracks, QueueContext("tracks"))
        val ctx = queueContext(c)
        c.addMediaItems(c.currentMediaItemIndex + 1, tracks.map { trackMediaItem(it, ctx, covers = covers) })
    }

    override fun addToQueue(tracks: List<TrackSummary>) = withController { c ->
        if (Extras.kind(c.currentMediaItem) != PlayKind.Track) return@withController playTracks(tracks, QueueContext("tracks"))
        val ctx = queueContext(c)
        c.addMediaItems(tracks.map { trackMediaItem(it, ctx, covers = covers) })
    }

    override fun jumpTo(queueIndex: Int) = withController { c ->
        c.seekToDefaultPosition(queueIndex)
        c.play()
    }

    override fun removeFromQueue(queueIndex: Int) = withController { it.removeMediaItem(queueIndex) }

    override fun moveInQueue(from: Int, to: Int) = withController { it.moveMediaItem(from, to) }

    override fun startRadio(seed: RadioSeed) = send(PlayerCommands.START_RADIO, PlayerCommands.radio(seed))

    override fun stopAutoplay() = send(PlayerCommands.STOP_AUTOPLAY, Bundle.EMPTY)

    override fun skipSegment() = send(PlayerCommands.SKIP_SEGMENT, Bundle.EMPTY)

    override fun undoSkip() = send(PlayerCommands.UNDO_SKIP, Bundle.EMPTY)

    // --- transport ------------------------------------------------------------------------------------------------

    override fun play() = withController { it.play() }
    override fun pause() = withController { it.pause() }
    override fun toggle() = withController { if (it.playWhenReady && it.playbackState != Player.STATE_ENDED) it.pause() else it.play() }
    override fun seekTo(positionMs: Long) = withController { it.seekTo(positionMs.coerceAtLeast(0)) }
    override fun skipBack() = withController { it.seekBack() }
    override fun skipForward() = withController { it.seekForward() }
    override fun previous() = withController { it.seekToPrevious() }
    override fun next() = withController { it.seekToNext() }
    override fun previousChapter() = withController { it.seekToPrevious() }
    override fun nextChapter() = withController { it.seekToNext() }
    override fun setSpeed(speed: Float) = send(PlayerCommands.SET_SPEED, PlayerCommands.speed(speed))
    override fun setSleep(mode: SleepMode) = send(PlayerCommands.SET_SLEEP, PlayerCommands.sleep(mode))

    override fun toggleShuffle() = withController { it.shuffleModeEnabled = !it.shuffleModeEnabled }

    override fun cycleRepeat() = withController {
        it.repeatMode = when (it.repeatMode) {
            Player.REPEAT_MODE_OFF -> Player.REPEAT_MODE_ALL
            Player.REPEAT_MODE_ALL -> Player.REPEAT_MODE_ONE
            else -> Player.REPEAT_MODE_OFF
        }
    }

    override fun retry() = withController {
        hub.setError(null)
        it.prepare()
        it.play()
    }

    override fun dismissOtherDevice() = hub.dismissOtherDevice()

    override fun unload() {
        resolver.clear()
        scope.launch { settings.setMusicSession(null) }
        controller?.let { it.stop(); it.clearMediaItems() }
    }

    override fun markEpisodePlayed(episodeId: String, durationMs: Long, played: Boolean) {
        scope.launch {
            outbox.enqueueProgress(
                itemId = episodeId,
                targetType = com.woodarddigital.soundbucket.core.model.TargetType.EPISODE,
                positionMs = if (played) durationMs else 0,
                durationMs = durationMs.coerceAtLeast(1),
                isFinished = played,
            )
        }
    }

    override fun addBookmark(note: String): String? {
        val s = state.value
        val id = s.bookId ?: return null
        val position = positionMs()
        val bookmarkId = java.util.UUID.randomUUID().toString()
        scope.launch { outbox.enqueueBookmarkUpsert(id, position, note, bookmarkId) }
        return bookmarkId
    }
}
