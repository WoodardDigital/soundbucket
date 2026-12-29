package com.woodarddigital.soundbucket.core.player

import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ShuffleOrder.DefaultShuffleOrder
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.OutboxWriter
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.model.TargetType
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.player.auto.CoverUris
import kotlin.math.abs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Everything the player does besides playing. It owns one ExoPlayer and wires, as a [Player.Listener]:
 * progress (books, episodes), plays (music), the sleep timer, radio and autoplay, error recovery, offload and wake
 * mode, and the idle stop. All of it runs on the main thread; the only timers are the ones that exist while playing
 * (the 15 s progress loop, a pending sleep) and the single idle timeout while paused.
 *
 * The MediaSession sees [sessionPlayer], not the ExoPlayer, so previous/next and seek buttons mean what they do on the
 * web (chapters for a book, 15 s and 30 s for spoken audio).
 */
@UnstableApi
class PlaybackEngine(
    private val context: Context,
    val exo: ExoPlayer,
    private val bookFiles: BookFilesCache,
    private val scope: CoroutineScope,
    writeScope: CoroutineScope,
    private val source: SpokenSource,
    private val me: suspend () -> MeSnapshot?,
    outbox: OutboxWriter,
    private val settings: PlayerSettings,
    private val resolver: StreamResolver,
    private val local: LocalMediaLookup,
    private val radio: RadioManager,
    private val reporter: ClientErrorReporter?,
    private val hub: PlaybackHub,
    private val now: () -> Long = System::currentTimeMillis,
    private val onIdleTimeout: () -> Unit = {},
    /** Called when the kind of loaded item changes, so the session can pick its notification buttons. */
    private val onKindChanged: (PlayKind?) -> Unit = {},
    /** Skip segments of an episode (null: no skipping, as in tests that do not care). */
    private val segments: SegmentSource? = null,
    private val idleTimeoutMs: Long = IDLE_TIMEOUT_MS,
    /** Whether a stream can be fetched; offline network errors wait for it instead of retrying and skipping. */
    private val network: PlaybackNetwork = AlwaysOnline,
) : Player.Listener, SpokenInfo {

    private val main = Handler(Looper.getMainLooper())

    /** Artwork of what this engine loads is a content URI of our cover provider, so a head unit can show it. */
    private val covers = CoverUris(CoverUris.authorityOf(context.packageName))

    override var skipBackMs: Long = PlayerSettings.DEFAULT_SKIP_BACK_MS
        private set
    override var skipForwardMs: Long = PlayerSettings.DEFAULT_SKIP_FORWARD_MS
        private set
    override val kind: PlayKind? get() = Extras.kind(exo.currentMediaItem)
    override val book: BookTimeline? get() = if (kind == PlayKind.Book) hub.book.value?.timeline else null

    val sessionPlayer: Player = SbPlayer(exo, this)

    private var knownDurationMs = 0L
    private val progress = ProgressTracker(scope, writeScope, outbox, object : ProgressHost {
        override val isPlaying get() = exo.isPlaying
        override val positionMs get() = exo.currentPosition
        override val durationMs get() = exo.duration.takeIf { it != C.TIME_UNSET && it > 0 } ?: knownDurationMs
    }, now)
    private val plays = PlayTracker(writeScope, outbox, now)
    private val sleep = SleepTimer(
        scope,
        object : SleepHost {
            override val isPlaying get() = exo.isPlaying
            override val positionMs get() = exo.currentPosition
            override val speed get() = exo.playbackParameters.speed
            override var volume: Float
                get() = exo.volume
                set(v) { exo.volume = v }
            override fun pause() = exo.pause()
        },
        chapterEndAt = { book?.chapterEndAt(exo.currentPosition) },
        now = now,
    )

    /** Skipping of the loaded episode (YOUTUBE-ADSKIP-SPEC 7.3). Lives with the engine, so it runs wherever the service does. */
    private val skipper = SegmentSkipper(ExoSkipHost(exo), scope, { hub.setSkip(it) })
    private var segmentJob: Job? = null

    fun skipSegment() = skipper.skipActive()
    fun undoSkip() = skipper.undoLast()

    private var activeKind: PlayKind? = null
    private var notifiedKind: PlayKind? = null
    private var speedKey: String? = null
    private var attempt = 0
    private var skipStreak = 0
    private var radioSession: RadioSession? = null
    private var autoplayDisabled = false
    private var autoplayArmedFor: String? = null
    private val startedIds = ArrayDeque<String>()
    private var newQueue = false

    /**
     * Counts explicit changes of what is loaded (every [beforeReplace], and the start of an explicit book or episode play).
     * [restoreLast] takes it when it starts and applies nothing if it moved, so a restore still waiting on the network or
     * storage never replaces what someone asked to play in the meantime.
     */
    private var generation = 0
    private var upcoming: List<String> = emptyList()
    private var idleJob: Job? = null
    private var otherDeviceJob: Job? = null
    private var appliedOffload: Pair<Float, PlayKind?>? = null
    private var pendingRetry: Job? = null
    /** When the current outage started ([now]), or null while not waiting for the network. */
    private var waitingSince: Long? = null
    private var jobs = mutableListOf<Job>()

    fun attach() {
        exo.addListener(this)
        resolver.upcomingTrackIds = { upcoming }
        resolver.onUnavailable = { ids -> main.post { dropUnavailable(ids) } }
        jobs += scope.launch { settings.skipBackMs.collect { skipBackMs = it } }
        jobs += scope.launch { settings.skipForwardMs.collect { skipForwardMs = it } }
        jobs += scope.launch { sleep.state.collect { hub.setSleep(it) } }
        scope.launch { refreshMe() }
        applyOffload()
        hub.setServiceUp(true)
    }

    fun release() {
        endActive()
        exo.removeListener(this)
        jobs.forEach { it.cancel() }
        idleJob?.cancel()
        otherDeviceJob?.cancel()
        pendingRetry?.cancel()
        hub.setServiceUp(false)
    }

    private suspend fun refreshMe() {
        runCatching { me()?.playMinSeconds }.getOrNull()?.let { plays.minPlayMs = it * 1000L }
    }

    // --- starting things -------------------------------------------------------------------------------------

    /** Loads a book as one timeline. Returns false (and sets the error) when it cannot be played. */
    suspend fun playBook(itemId: String, autoplay: Boolean, startMs: Long? = null): Boolean = playBook(itemId, autoplay, startMs, null)

    /** [restoreGen] is set only by [restoreLast]: it gives up (false, nothing changed) when something else was started meanwhile. */
    private suspend fun playBook(itemId: String, autoplay: Boolean, startMs: Long?, restoreGen: Int?): Boolean {
        if (restoreGen == null) generation++
        if (kind == PlayKind.Book && exo.currentMediaItem?.mediaId == itemId && hub.book.value?.itemId == itemId) {
            startMs?.let { exo.seekTo(it) }
            if (autoplay) sessionPlayer.play()
            return true
        }
        val detail = source.book(itemId)
        if (restoreGen != null && superseded(restoreGen)) return false
        if (detail == null || detail.files.isEmpty()) {
            hub.setError(RecoveryPolicy.CHECK_CONNECTION)
            return false
        }
        beforeReplace()
        val timeline = BookTimeline.of(detail)
        val start = startMs ?: resumePosition(detail.progress, source.progress(TargetType.BOOK, itemId), timeline.durationMs)
        val speed = settings.speedFor("book:$itemId")
        speedKey = "book:$itemId"
        knownDurationMs = timeline.durationMs
        hub.setBook(BookInfo(itemId, timeline))
        hub.setError(null)
        exo.volume = 1f
        exo.shuffleModeEnabled = false
        exo.repeatMode = Player.REPEAT_MODE_OFF
        exo.playbackParameters = PlaybackParameters(speed, 1f)
        hub.setSpeed(speed)
        bookFiles.put(detail)
        exo.setMediaItems(listOf(bookMediaItem(detail, covers)), 0, start)
        activeKind = PlayKind.Book
        val downloaded = detail.files.firstOrNull()?.let { local.localFile(MediaRef.BookFile(itemId, it.id)) } != null
        progress.begin(SpokenTarget(TargetType.BOOK, itemId, streamed = !downloaded), start)
        watchOtherDevice(TargetType.BOOK, itemId)
        exo.setWakeMode(BatteryPolicy.wakeMode(downloaded))
        exo.prepare()
        exo.playWhenReady = autoplay
        applyOffload()
        return true
    }

    suspend fun playEpisode(episodeId: String, autoplay: Boolean, startMs: Long? = null): Boolean = playEpisode(episodeId, autoplay, startMs, null)

    private suspend fun playEpisode(episodeId: String, autoplay: Boolean, startMs: Long?, restoreGen: Int?): Boolean {
        if (restoreGen == null) generation++
        if (kind == PlayKind.Episode && exo.currentMediaItem?.mediaId == episodeId) {
            startMs?.let { exo.seekTo(it) }
            if (autoplay) sessionPlayer.play()
            return true
        }
        val detail = source.episode(episodeId)
        if (restoreGen != null && superseded(restoreGen)) return false
        if (detail == null) {
            hub.setError(RecoveryPolicy.CHECK_CONNECTION)
            return false
        }
        beforeReplace()
        val duration = detail.durationMs ?: detail.progress?.durationMs ?: 0
        val localProgress = source.progress(TargetType.EPISODE, episodeId)
        val serverProgress = detail.progress?.let { com.woodarddigital.soundbucket.core.model.ItemProgress(it.positionMs, it.durationMs, it.isFinished, it.updatedAt) }
        val start = startMs ?: resumePosition(serverProgress, localProgress, duration)
        val key = "show:${detail.podcastId}"
        val speed = settings.speedFor(key)
        speedKey = key
        knownDurationMs = duration
        hub.setBook(null)
        hub.setError(null)
        exo.volume = 1f
        exo.shuffleModeEnabled = false
        exo.repeatMode = Player.REPEAT_MODE_OFF
        exo.playbackParameters = PlaybackParameters(speed, 1f)
        hub.setSpeed(speed)
        exo.setMediaItems(listOf(episodeMediaItem(detail.toSummary(), duration, covers)), 0, start)
        activeKind = PlayKind.Episode
        val downloaded = local.localFile(MediaRef.Episode(episodeId)) != null
        progress.begin(SpokenTarget(TargetType.EPISODE, episodeId, streamed = !downloaded), start)
        watchOtherDevice(TargetType.EPISODE, episodeId)
        watchSegments(episodeId, duration, downloaded)
        exo.setWakeMode(BatteryPolicy.wakeMode(downloaded))
        exo.prepare()
        exo.playWhenReady = autoplay
        applyOffload()
        return true
    }

    /** Starts a radio from [seed]. Returns false when the server has nothing (or cannot be reached). */
    suspend fun startRadio(seed: RadioSeed): Boolean {
        val batch = radio.start(seed) ?: return false
        beforeReplace()
        val ctx = QueueContext("radio", "radio", "${batch.seedTitle} radio")
        radioSession = batch.session
        autoplayDisabled = true
        exo.shuffleModeEnabled = false
        exo.repeatMode = Player.REPEAT_MODE_OFF
        exo.setMediaItems(batch.tracks.map { trackMediaItem(it, ctx, covers = covers) }, 0, 0)
        exo.prepare()
        exo.playWhenReady = true
        return true
    }

    /** Switch to the stored music session paused (cold start). Returns false when there is none. */
    suspend fun restoreLast(): Boolean {
        if (exo.mediaItemCount > 0) return true
        val gen = generation
        val saved = settings.musicSession()
        if (superseded(gen)) return exo.mediaItemCount > 0
        MusicSessionStore.restore(saved, now(), covers)?.let { s ->
            beforeReplace()
            exo.shuffleModeEnabled = s.shuffle
            exo.repeatMode = when (s.repeat) { "all" -> Player.REPEAT_MODE_ALL; "one" -> Player.REPEAT_MODE_ONE; else -> Player.REPEAT_MODE_OFF }
            exo.setMediaItems(s.items, s.index, s.positionMs)
            exo.prepare()
            exo.playWhenReady = false
            return true
        }
        val last = source.lastListening()
        if (superseded(gen)) return exo.mediaItemCount > 0
        val (type, id) = last ?: return false
        val ok = if (type == "episode") playEpisode(id, false, null, gen) else playBook(id, false, null, gen)
        // Giving up because something else was started counts as restored: there is something to play.
        return ok || (superseded(gen) && exo.mediaItemCount > 0)
    }

    /** True when a restore that began at [gen] must not apply anything: something was started, or is loaded. */
    private fun superseded(gen: Int): Boolean = gen != generation || exo.mediaItemCount > 0

    // --- user actions ----------------------------------------------------------------------------------------

    fun setSpeed(speed: Float) {
        if (activeKind != PlayKind.Book && activeKind != PlayKind.Episode) return
        val v = speed.coerceIn(PlayerSettings.MIN_SPEED, PlayerSettings.MAX_SPEED)
        exo.playbackParameters = PlaybackParameters(v, 1f)
        speedKey?.let { k -> scope.launch { settings.setSpeed(k, v) } }
    }

    fun setSleep(mode: SleepMode) = sleep.set(mode)

    fun stopAutoplay() {
        autoplayDisabled = true
        hub.setAutoplay(null)
        val timeline = exo.currentTimeline
        for (i in timeline.windowCount - 1 downTo exo.currentMediaItemIndex + 1) {
            if (exo.getMediaItemAt(i).mediaMetadata.extras?.getBoolean(Extras.AUTOPLAY) == true) exo.removeMediaItem(i)
        }
    }

    /** Called by the session before it replaces the queue, while the old item is still loaded. */
    fun beforeReplace() {
        generation++
        endActive()
        newQueue = true
    }

    private fun endActive() {
        progress.stop()
        plays.finish()
        sleep.cancel()
        otherDeviceJob?.cancel()
        pendingRetry?.cancel()
        stopWaiting()
        segmentJob?.cancel()
        segmentJob = null
        skipper.clear()
        radioSession = null
        autoplayDisabled = false
        autoplayArmedFor = null
        startedIds.clear()
        attempt = 0
        skipStreak = 0
        hub.setAutoplay(null)
        hub.setOtherDevice(null)
        if (activeKind == PlayKind.Book || activeKind == PlayKind.Episode) {
            exo.playbackParameters = PlaybackParameters(1f, 1f)
            hub.setSpeed(1f)
            hub.setBook(null)
        }
        activeKind = null
        speedKey = null
    }

    // --- spoken: the other-device prompt ---------------------------------------------------------------------

    private fun watchOtherDevice(type: String, id: String) {
        otherDeviceJob?.cancel()
        otherDeviceJob = scope.launch {
            source.observeProgress(type, id).collect { row ->
                if (row != null && !exo.isPlaying && !row.isFinished && abs(row.positionMs - exo.currentPosition) >= OTHER_DEVICE_DELTA_MS) {
                    hub.setOtherDevice(OtherDevicePrompt(id, row.positionMs))
                }
            }
        }
    }

    // --- skip segments ---------------------------------------------------------------------------------------

    /**
     * Skipping for an episode: what is stored is used at once (so a download skips offline), a refresh runs when there is a
     * network, and the stored copy is watched so a flag or a changed skip mode takes effect while playing. The ranges are
     * only used for the file they were computed on ([CachedSegments.usable]).
     */
    private fun watchSegments(episodeId: String, durationMs: Long, downloaded: Boolean) {
        val source = segments ?: return
        segmentJob?.cancel()
        skipper.load(episodeId, durationMs)
        segmentJob = scope.launch {
            launch {
                // Both sides matter: the segments can load before the stream response names its file, or after.
                val streamFile = if (downloaded) flowOf<String?>(null) else resolver.observeEpisodeFileId(episodeId)
                combine(source.observe(episodeId), streamFile) { cached, fileId -> cached to fileId }.collect { (cached, fileId) ->
                    skipper.setSegments(episodeId, cached?.usable(downloaded, fileId).orEmpty(), cached?.durationMs)
                }
            }
            launch { runCatching { source.refresh(episodeId) } }
            launch { source.modeChanges().collect { runCatching { source.refresh(episodeId) } } }
        }
    }

    // --- Player.Listener -------------------------------------------------------------------------------------

    override fun onIsPlayingChanged(isPlaying: Boolean) {
        if (isPlaying) {
            hub.setError(null)
            hub.setOtherDevice(null)
            attempt = 0
            skipStreak = 0
            stopWaiting()
        }
        progress.onPlayingChanged(isPlaying, flush = !exo.playWhenReady)
        plays.onPlayingChanged(isPlaying)
        sleep.onPlayingChanged(isPlaying)
        if (!isPlaying && !exo.playWhenReady && kind == PlayKind.Track) saveMusicSession()
        updateIdleTimer()
    }

    override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
        val k = Extras.kind(mediaItem)
        if (activeKind != null && k != activeKind) endActive()
        if (k == PlayKind.Track && mediaItem != null) trackStarted(mediaItem)
        if (k != null && activeKind == null) activeKind = k
        if (k != notifiedKind) {
            notifiedKind = k
            onKindChanged(k)
        }
        updateWakeMode(mediaItem)
        applyOffload()
    }

    private fun trackStarted(item: MediaItem) {
        if (activeKind == null) activeKind = PlayKind.Track
        val id = item.mediaMetadata.extras?.getString(Extras.TRACK_ID) ?: item.mediaId
        val duration = item.mediaMetadata.extras?.getLong(Extras.DURATION_MS) ?: 0
        val ctx = Extras.context(item)?.playContext ?: PlayContext.None
        plays.begin(id, duration, ctx, streamed = local.localFile(MediaRef.Track(id)) == null, playing = exo.isPlaying)
        startedIds.remove(id)
        startedIds.addLast(id)
        while (startedIds.size > 50) startedIds.removeFirst()
        hub.setError(null)
        val banner = if (item.mediaMetadata.extras?.getBoolean(Extras.AUTOPLAY) == true) {
            AutoplayBanner(Extras.context(item)?.name.orEmpty())
        } else null
        hub.setAutoplay(banner)
        updateUpcoming()
        extendQueueIfNeeded(item)
        saveMusicSession()
    }

    override fun onTimelineChanged(timeline: Timeline, reason: Int) {
        if (reason == Player.TIMELINE_CHANGE_REASON_PLAYLIST_CHANGED && newQueue && timeline.windowCount > 0 && kind == PlayKind.Track) {
            newQueue = false
            if (exo.shuffleModeEnabled) {
                // The track that starts plays first; the rest follow in random order.
                val n = timeline.windowCount
                val cur = exo.currentMediaItemIndex
                val rest = (0 until n).filter { it != cur }.shuffled()
                exo.setShuffleOrder(DefaultShuffleOrder(intArrayOf(cur) + rest.toIntArray(), now()))
            }
        }
        updateUpcoming()
    }

    override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
        if (reason == Player.DISCONTINUITY_REASON_SEEK || reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT) {
            progress.onSeek()
            sleep.onPositionChanged()
            skipper.onSeek(newPosition.positionMs)
        }
    }

    override fun onPlaybackStateChanged(state: Int) {
        when (state) {
            // Back from an outage, even if paused meanwhile.
            Player.STATE_READY -> if (waitingSince != null) stopWaiting()
            Player.STATE_ENDED -> {
                if (activeKind == PlayKind.Track) {
                    plays.finish()
                    saveMusicSession()
                } else progress.onEnded()
            }
        }
        updateIdleTimer()
    }

    override fun onPlaybackParametersChanged(playbackParameters: PlaybackParameters) {
        hub.setSpeed(playbackParameters.speed)
        sleep.onPositionChanged()
        applyOffload()
    }

    override fun onRepeatModeChanged(repeatMode: Int) {
        if (kind == PlayKind.Track) persistMusicModes()
        updateUpcoming()
    }

    override fun onShuffleModeEnabledChanged(shuffleModeEnabled: Boolean) {
        if (kind == PlayKind.Track) persistMusicModes()
        updateUpcoming()
    }

    private fun persistMusicModes() {
        val repeat = when (exo.repeatMode) { Player.REPEAT_MODE_ALL -> RepeatChoice.All; Player.REPEAT_MODE_ONE -> RepeatChoice.One; else -> RepeatChoice.Off }
        val shuffle = exo.shuffleModeEnabled
        scope.launch { settings.setMusicModes(shuffle, repeat) }
    }

    override fun onPlayerError(error: PlaybackException) {
        val item = exo.currentMediaItem
        val k = Extras.kind(item)
        val ref: MediaRef? = when (k) {
            PlayKind.Track -> MediaRef.Track(item!!.mediaId)
            PlayKind.Episode -> MediaRef.Episode(item!!.mediaId)
            PlayKind.Book -> MediaRef.BookFile(item!!.mediaId, "")
            null -> null
        }
        val isLocal = when (k) {
            PlayKind.Track, PlayKind.Episode -> ref != null && local.localFile(ref) != null
            PlayKind.Book -> hub.book.value?.timeline?.files?.firstOrNull()?.let { local.localFile(MediaRef.BookFile(item!!.mediaId, it.fileId)) } != null
            null -> false
        }
        val online = network.online()
        val waited = waitingSince?.let { now() - it } ?: 0L
        val r = RecoveryPolicy.decide(error, k, isLocal, attempt, ref != null && resolver.canFallBack(ref), online, waited, lanOnly = !online && network.unvalidated())
        // A retry keeps the outage's start, so a flapping network still ends within the bound; anything else ends the outage.
        if (r is Recovery.Retry) hub.setWaitingForNetwork(false) else if (r !is Recovery.WaitForNetwork) stopWaiting()
        when (r) {
            is Recovery.WaitForNetwork -> waitForNetwork(r.probeMs)
            is Recovery.Retry -> {
                attempt++
                ref?.let { resolver.invalidate(it, r.fallback) }
                pendingRetry?.cancel()
                pendingRetry = scope.launch {
                    if (r.delayMs > 0) delay(r.delayMs)
                    exo.prepare()
                }
            }
            Recovery.Skip -> skipCurrent(error, item)
            is Recovery.NotReady -> {
                attempt = 0
                pendingRetry?.cancel()
                ref?.let { resolver.invalidate(it) }
                hub.setError(r.message)
            }
            is Recovery.Fail -> {
                hub.setError(r.message)
                // An outage is not worth a report (and the server could not be reached to receive it anyway).
                if (r.source != "network") reporter?.playback(k?.wire ?: "unknown", r.source, error.errorCodeName, error.message ?: r.message)
            }
        }
    }

    /**
     * Offline: keep the item and its position, say so, and open it again as soon as the network is back (or after
     * [probeMs], in case the system is wrong about being offline). The wait does not use up retries; once the network
     * is back a failing server still ends in the usual retries and error.
     */
    private fun waitForNetwork(probeMs: Long) {
        if (waitingSince == null) waitingSince = now()
        hub.setError(null)
        hub.setWaitingForNetwork(true)
        pendingRetry?.cancel()
        pendingRetry = scope.launch {
            // Paused: nothing to resume, so do not probe the radio; wait for the network to come back and stay quiet.
            val back = if (exo.playWhenReady) withTimeoutOrNull(probeMs) { network.changes.first { it } } else network.changes.first { it }
            // A probe that fails again goes straight back to waiting; only a returning network earns fresh retries.
            if (back != null) attempt = 0
            exo.prepare()
        }
    }

    private fun stopWaiting() {
        waitingSince = null
        hub.setWaitingForNetwork(false)
    }

    private fun skipCurrent(error: PlaybackException, item: MediaItem?) {
        val title = item?.mediaMetadata?.title?.toString().orEmpty()
        plays.finish()
        skipStreak++
        reporter?.playback("track", "stream", error.errorCodeName, "Music track skipped after playback errors")
        attempt = 0
        if (skipStreak >= MAX_SKIPS || !exo.hasNextMediaItem()) {
            hub.setError(RecoveryPolicy.CHECK_CONNECTION)
            return
        }
        hub.notice("Couldn't play $title, skipped")
        exo.seekToNextMediaItem()
        exo.prepare()
        exo.play()
    }

    /** Removes upcoming tracks the server said it cannot stream. The current track stays so its error is handled. */
    private fun dropUnavailable(ids: List<String>) {
        val set = ids.toSet()
        for (i in exo.currentTimeline.windowCount - 1 downTo 0) {
            if (i != exo.currentMediaItemIndex && exo.getMediaItemAt(i).mediaId in set) exo.removeMediaItem(i)
        }
    }

    // --- queue growth ----------------------------------------------------------------------------------------

    private fun remainingAfterCurrent(): Int {
        val t = exo.currentTimeline
        if (t.isEmpty) return 0
        var n = 0
        var i = t.getNextWindowIndex(exo.currentMediaItemIndex, Player.REPEAT_MODE_OFF, exo.shuffleModeEnabled)
        while (i != C.INDEX_UNSET) {
            n++
            i = t.getNextWindowIndex(i, Player.REPEAT_MODE_OFF, exo.shuffleModeEnabled)
        }
        return n
    }

    private fun updateUpcoming() {
        val t = exo.currentTimeline
        if (t.isEmpty || exo.currentMediaItemIndex < 0) { upcoming = emptyList(); return }
        val out = ArrayList<String>(3)
        var i = t.getNextWindowIndex(exo.currentMediaItemIndex, exo.repeatMode.takeIf { it != Player.REPEAT_MODE_ONE } ?: Player.REPEAT_MODE_OFF, exo.shuffleModeEnabled)
        while (i != C.INDEX_UNSET && out.size < 3 && i != exo.currentMediaItemIndex) {
            out += exo.getMediaItemAt(i).mediaMetadata.extras?.getString(Extras.TRACK_ID) ?: exo.getMediaItemAt(i).mediaId
            i = t.getNextWindowIndex(i, Player.REPEAT_MODE_OFF, exo.shuffleModeEnabled)
        }
        upcoming = out
    }

    private fun extendQueueIfNeeded(item: MediaItem) {
        val ctx = Extras.context(item)
        val remaining = remainingAfterCurrent()
        val session = radioSession
        if (ctx?.type == "radio" && session != null) {
            if (remaining <= RadioManager.LOW_WATER) scope.launch {
                radio.refill(session)?.let { append(it, ctx, autoplay = item.mediaMetadata.extras?.getBoolean(Extras.AUTOPLAY) == true) }
            }
            return
        }
        if (remaining == 0 && exo.repeatMode == Player.REPEAT_MODE_OFF && RadioManager.canAutoplayFrom(ctx) &&
            !autoplayDisabled && autoplayArmedFor != item.mediaId
        ) {
            autoplayArmedFor = item.mediaId
            val started = startedIds.toList()
            val queue = (0 until exo.currentTimeline.windowCount).map { exo.getMediaItemAt(it).mediaId }
            scope.launch {
                val allowed = RadioManager.autoplayAllowed(runCatching { me()?.preferences?.musicAutoplay }.getOrNull())
                if (!allowed) return@launch
                val batch = radio.autoplay(started, queue) ?: return@launch
                if (autoplayDisabled) return@launch
                radioSession = batch.session
                val similar = QueueContext("radio", "radio", "Similar to ${ctx!!.name}")
                append(batch.tracks, similar, autoplay = true)
            }
        }
    }

    private fun append(tracks: List<TrackSummary>, ctx: QueueContext, autoplay: Boolean) {
        exo.addMediaItems(tracks.map { trackMediaItem(it, ctx, autoplay, covers) })
        updateUpcoming()
    }

    // --- battery and housekeeping ----------------------------------------------------------------------------

    private fun updateWakeMode(item: MediaItem?) {
        val k = Extras.kind(item) ?: return
        val downloaded = when (k) {
            PlayKind.Track -> local.localFile(MediaRef.Track(item!!.mediaId)) != null
            PlayKind.Episode -> local.localFile(MediaRef.Episode(item!!.mediaId)) != null
            PlayKind.Book -> hub.book.value?.timeline?.files?.firstOrNull()?.let { local.localFile(MediaRef.BookFile(item!!.mediaId, it.fileId)) } != null
        }
        exo.setWakeMode(BatteryPolicy.wakeMode(downloaded))
    }

    private fun applyOffload() {
        val speed = exo.playbackParameters.speed
        val k = kind
        val key = speed to k
        if (key == appliedOffload) return
        appliedOffload = key
        exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
            .setAudioOffloadPreferences(BatteryPolicy.offloadPreferences(speed, k))
            .build()
    }

    private fun updateIdleTimer() {
        idleJob?.cancel()
        idleJob = null
        val idle = !exo.playWhenReady && exo.mediaItemCount > 0 &&
            (exo.playbackState != Player.STATE_IDLE || hub.error.value != null || hub.waitingForNetwork.value)
        if (!idle) return
        idleJob = scope.launch {
            delay(idleTimeoutMs)
            if (kind == PlayKind.Track) saveMusicSession()
            exo.stop()
            onIdleTimeout()
        }
    }

    private fun saveMusicSession() {
        if (kind != PlayKind.Track || exo.mediaItemCount == 0) return
        val json = MusicSessionStore.snapshot(exo, now()) ?: return
        scope.launch { settings.setMusicSession(json) }
    }

    companion object {
        const val IDLE_TIMEOUT_MS = 10 * 60_000L
        const val OTHER_DEVICE_DELTA_MS = 30_000L
        const val MAX_SKIPS = 3
    }
}
