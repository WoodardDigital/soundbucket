package com.woodarddigital.soundbucket.core.player

import android.content.Intent
import android.os.Bundle
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.CommandButton
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaConstants
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionCommands
import androidx.media3.session.SessionError
import androidx.media3.session.SessionResult
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.SettableFuture
import com.woodarddigital.soundbucket.core.data.LibraryWriter
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.SyncEngine
import com.woodarddigital.soundbucket.core.data.OutboxWriter
import com.woodarddigital.soundbucket.core.network.PlaybackApi
import com.woodarddigital.soundbucket.core.network.TokenStore
import com.woodarddigital.soundbucket.core.player.auto.AutoBrowseTree
import com.woodarddigital.soundbucket.core.player.auto.AutoIds
import com.woodarddigital.soundbucket.core.player.auto.AutoPlay
import com.woodarddigital.soundbucket.core.player.auto.CoverUris
import com.woodarddigital.soundbucket.core.player.auto.VoiceQuery
import dagger.hilt.android.AndroidEntryPoint
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient

/**
 * The one player service: books, music and podcasts through a single ExoPlayer and MediaSession. Media3 posts the
 * notification (foreground type `mediaPlayback`), handles audio focus and becoming-noisy, and routes Bluetooth and
 * lock-screen buttons to [PlaybackEngine.sessionPlayer].
 *
 * The browse tree is Android Auto's (A6): [AutoBrowseTree] answers `onGetLibraryRoot`, `onGetChildren`, `onGetItem` and search from
 * Room, and a tapped node is turned into a queue (music) or handed to the engine (books, episodes, radio) in `onSetMediaItems`.
 */
@UnstableApi
@AndroidEntryPoint
class PlaybackService : MediaLibraryService() {
    @Inject lateinit var okHttp: OkHttpClient
    @Inject lateinit var api: PlaybackApi
    @Inject lateinit var cacheHolder: StreamCacheHolder
    @Inject lateinit var resolver: StreamResolver
    @Inject lateinit var local: LocalMediaLookup
    @Inject lateinit var bookFiles: BookFilesCache
    @Inject lateinit var settings: PlayerSettings
    @Inject lateinit var outbox: OutboxWriter
    @Inject lateinit var meRepository: MeRepository
    @Inject lateinit var spoken: SpokenSource
    @Inject lateinit var radio: RadioManager
    @Inject lateinit var hub: PlaybackHub
    @Inject lateinit var imageLoader: coil3.ImageLoader
    @Inject lateinit var autoTree: AutoBrowseTree
    @Inject lateinit var widgetSinks: WidgetSinks
    @Inject lateinit var tokens: TokenStore
    @Inject lateinit var segmentSource: SegmentSource
    @Inject lateinit var network: PlaybackNetwork
    @Inject lateinit var downloadedFiles: com.woodarddigital.soundbucket.core.download.DownloadedFiles
    @Inject lateinit var music: MusicRepository
    @Inject lateinit var library: LibraryWriter
    @Inject lateinit var syncEngine: SyncEngine
    @Inject lateinit var covers: CoverUris

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val writeScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var engine: PlaybackEngine? = null
    private var session: MediaLibrarySession? = null
    private var widget: WidgetPusher? = null

    override fun onCreate() {
        super.onCreate()
        // Disk and Keystore work a cold start would otherwise do on the main thread: the token (onConnect asks whether
        // the user is signed in), the downloaded-files map and the stream cache. A lookup that comes first still works.
        writeScope.launch(Dispatchers.IO) { runCatching { tokens.token() } }
        writeScope.launch(Dispatchers.IO) { runCatching { downloadedFiles.warm() } }
        writeScope.launch(Dispatchers.IO) { runCatching { cacheHolder.cache } }
        val client = cacheHolder.client(okHttp)
        val dataSources: DataSource.Factory = PlaybackDataSourceFactory.withLazyCache(client, resolver, local) { cacheHolder.cache }
        val sources = SbMediaSourceFactory(DefaultMediaSourceFactory(dataSources), bookFiles)
        val exo = ExoPlayer.Builder(this)
            .setMediaSourceFactory(sources)
            .setLoadControl(BatteryPolicy.loadControl())
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()
        val reporter = ClientErrorReporter(api, writeScope, appVersion())
        val e = PlaybackEngine(
            context = this,
            exo = exo,
            bookFiles = bookFiles,
            scope = scope,
            writeScope = writeScope,
            source = spoken,
            me = { meRepository.current() },
            outbox = outbox,
            settings = settings,
            resolver = resolver,
            local = local,
            radio = radio,
            reporter = reporter,
            hub = hub,
            onIdleTimeout = { stopSelf() },
            onKindChanged = { kind -> loadedKind = kind; updateButtons() },
            segments = segmentSource,
            network = network,
        )
        e.attach()
        engine = e
        // "Skip sponsor" / "Undo skip" as a media-session button, so it works from the notification, the lock screen and Auto.
        scope.launch { hub.skip.collect { updateButtons() } }
        // The car's buttons mirror the player: speed, the liked heart, shuffle and repeat.
        scope.launch { hub.speed.collect { updateButtons() } }
        scope.launch { music.observeLikedIds().collect { likedIds = it; updateButtons() } }
        scope.launch { settings.skipBackMs.collect { skipBack = it; updateButtons() } }
        scope.launch { settings.skipForwardMs.collect { skipForward = it; updateButtons() } }
        e.exo.addListener(object : Player.Listener {
            override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) = updateButtons()
            override fun onShuffleModeEnabledChanged(shuffleModeEnabled: Boolean) = updateButtons()
            override fun onRepeatModeChanged(repeatMode: Int) = updateButtons()
        })
        // The home-screen widget hears about player state changes from here and nowhere else (no polling).
        widget = WidgetPusher(e.sessionPlayer, { widgetSinks.all }).also { it.attach() }
        session = MediaLibrarySession.Builder(this, e.sessionPlayer, Callback(e))
            .setBitmapLoader(androidx.media3.session.CacheBitmapLoader(CoilBitmapLoader(this, imageLoader, scope)))
            .apply { openAppIntent()?.let { setSessionActivity(it) } }
            // A signed-out browse is answered with an authentication error; this shows it to a car as the playback error "Sign in to SoundBucket on your phone".
            .setLibraryErrorReplicationMode(MediaLibraryService.MediaLibrarySession.LIBRARY_ERROR_REPLICATION_MODE_FATAL)
            .build()
        watchAccountAndLibrary()
        setMediaNotificationProvider(
            DefaultMediaNotificationProvider.Builder(this).setChannelName(R.string.playback_channel_name).build(),
        )
    }

    private fun appVersion(): String =
        runCatching { packageManager.getPackageInfo(packageName, 0).versionName }.getOrNull() ?: "android"

    /** Books and episodes: skip back and forward in the notification and on the lock screen. Music keeps previous and next. */
    /**
     * Tapping the notification, the lock screen player or the media controls opens the app where it was. MainActivity is
     * `singleTask`, so the launch intent brings the running task forward (onNewIntent, no data) instead of starting over.
     */
    private fun openAppIntent(): android.app.PendingIntent? {
        val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return null
        launch.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP)
        return android.app.PendingIntent.getActivity(
            this, 0, launch,
            android.app.PendingIntent.FLAG_IMMUTABLE or android.app.PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    private var loadedKind: PlayKind? = null
    private var likedIds: Set<String> = emptySet()
    private var skipBack = PlayerSettings.DEFAULT_SKIP_BACK_MS
    private var skipForward = PlayerSettings.DEFAULT_SKIP_FORWARD_MS

    /**
     * The session's buttons. With no car connected they are what the notification and lock screen always had (back and forward as player
     * commands for spoken audio, none for music); while Android Auto is connected they are the car layout ([CarButtons], session commands
     * because Auto drops player-command buttons). Skip or Undo is added to either while skipping has something to say. Re-run when a
     * controller connects or disconnects.
     */
    private fun updateButtons() {
        val s = session ?: return
        val e = engine ?: return
        val skip = hub.skip.value
        val extra = skip.active?.let {
            CommandButton.Builder(CommandButton.ICON_SKIP_FORWARD)
                .setSessionCommand(PlayerCommands.SKIP_SEGMENT)
                .setDisplayName(com.woodarddigital.soundbucket.core.model.SegmentCategories.skipLabel(it.category))
                .setSlots(CommandButton.SLOT_OVERFLOW).build()
        } ?: skip.undo?.let {
            CommandButton.Builder(CommandButton.ICON_SKIP_BACK)
                .setSessionCommand(PlayerCommands.UNDO_SKIP)
                .setDisplayName("Undo skip")
                .setSlots(CommandButton.SLOT_OVERFLOW).build()
        }
        val trackId = e.exo.currentMediaItem?.mediaMetadata?.extras?.getString(Extras.TRACK_ID)
        val car = CarButtons.layout(
            CarButtonState(
                kind = loadedKind,
                liked = trackId != null && trackId in likedIds,
                shuffle = e.exo.shuffleModeEnabled,
                repeat = when (e.exo.repeatMode) { Player.REPEAT_MODE_ALL -> RepeatChoice.All; Player.REPEAT_MODE_ONE -> RepeatChoice.One; else -> RepeatChoice.Off },
                speed = hub.speed.value,
                skipBackMs = skipBack,
                skipForwardMs = skipForward,
            ),
        )
        val base: List<CommandButton> = if (loadedKind == PlayKind.Track || loadedKind == null) emptyList() else skipButtons()
        // One list for the platform session (Media3 has no separate one per controller there): the car's while a car is connected.
        val chosen = CarButtons.platformLayout(carConnected(s), car, base)
        s.setMediaButtonPreferences(ImmutableList.copyOf(chosen + listOfNotNull(extra)))
    }

    private fun carConnected(s: MediaSession): Boolean =
        s.connectedControllers.any { s.isAutoCompanionController(it) || s.isAutomotiveController(it) }

    private val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())

    private fun skipButtons(): ImmutableList<CommandButton> = ImmutableList.of(
        CommandButton.Builder(CommandButton.ICON_SKIP_BACK_15)
            .setPlayerCommand(androidx.media3.common.Player.COMMAND_SEEK_BACK).setDisplayName("Back").setSlots(CommandButton.SLOT_BACK).build(),
        CommandButton.Builder(CommandButton.ICON_SKIP_FORWARD_30)
            .setPlayerCommand(androidx.media3.common.Player.COMMAND_SEEK_FORWARD).setDisplayName("Forward").setSlots(CommandButton.SLOT_FORWARD).build(),
    )

    // --- the car hears about changes -----------------------------------------------------------------------------

    private var lastRefreshAt = 0L
    private var lastSyncNotifyAt = 0L
    private var syncNotifyJob: kotlinx.coroutines.Job? = null
    private var carStartsInFlight = 0

    /** Sign-in and sign-out, a finished sync and a player error: the car is told, so it never keeps showing an old answer. */
    private fun watchAccountAndLibrary() {
        scope.launch {
            tokens.hasToken.flowOn(Dispatchers.IO).distinctUntilChanged().collect { signedIn ->
                searchCache.clear()
                lastRefreshAt = 0L
                if (signedIn) session?.clearReplicatedLibraryError()
                notifyTreeChanged()
            }
        }
        // Each finished sync may have changed Continue listening and Liked songs. The writes the player makes sync often, so only now and then.
        scope.launch {
            syncEngine.status.map { it.lastSyncedAt }.distinctUntilChanged().drop(1).collect {
                val wait = TREE_NOTIFY_MIN_MS - (android.os.SystemClock.elapsedRealtime() - lastSyncNotifyAt)
                if (wait <= 0) notifyAfterSync()
                // One trailing notify, so a sync inside the window is not lost.
                else if (syncNotifyJob?.isActive != true) syncNotifyJob = scope.launch { kotlinx.coroutines.delay(wait); notifyAfterSync() }
            }
        }
        // What the phone's own screen says went wrong, said to the car too. (The app's own state is unchanged.)
        scope.launch {
            hub.error.collect { message ->
                // Not while a car start is failing (its own sentence is sent) or signed out (that would replace the sign-in error), and not "Downloading…".
                if (message != null && carStartsInFlight == 0 && !signedOut() && CarMessages.isCarError(message)) {
                    surfaceError(CarMessages.codeFor(message), CarMessages.forPlayback(message))
                }
            }
        }
    }

    /** Asks every browser to load the root and each folder again. Only those that opened a folder are told (Media3 tracks that). */
    private fun notifyTreeChanged() {
        val s = session ?: return
        searchCache.clear()
        AutoIds.REFRESHABLE.forEach { s.notifyChildrenChanged(it, 0, null) }
    }

    /** A sync can only have moved progress and likes: Continue listening, the Recent slot and Liked songs. */
    private fun notifyAfterSync() {
        val s = session ?: return
        lastSyncNotifyAt = android.os.SystemClock.elapsedRealtime()
        listOf(AutoIds.CONTINUE, AutoIds.RECENT_ID, AutoIds.LIKED).forEach { s.notifyChildrenChanged(it, 0, null) }
    }

    /** Never blocks a reply: at most every few minutes, the lists the tree reads are refreshed (each has its own cache lifetime), then the car reloads. */
    private fun refreshTreeSoon() {
        val now = android.os.SystemClock.elapsedRealtime()
        if (lastRefreshAt != 0L && now - lastRefreshAt < TREE_REFRESH_MS) return
        lastRefreshAt = now
        scope.launch {
            // Only when what the car lists really changed, not whenever something was refetched.
            val before = withContext(Dispatchers.Default) { runCatching { autoTree.signature() }.getOrNull() }
            runCatching { autoTree.refresh() }
            val after = withContext(Dispatchers.Default) { runCatching { autoTree.signature() }.getOrNull() }
            if (before != after) notifyTreeChanged()
        }
    }

    /** A message for the head unit (a non-fatal session error), to one browser or to every browser we trust; never to a transport-only caller. */
    private fun surfaceError(code: Int, message: String, to: MediaSession.ControllerInfo? = null) {
        val s = session ?: return
        val error = SessionError(code, message, resolutionExtras())
        val targets = if (to != null) listOf(to) else s.connectedControllers
        targets.filter { accessOf(s, it) != ControllerAccess.TransportOnly }.forEach { s.sendError(it, error) }
    }

    /** The "Open SoundBucket" action a head unit offers beside an error. */
    private fun resolutionExtras(): Bundle = Bundle().apply {
        openAppIntent()?.let {
            putParcelable(MediaConstants.EXTRAS_KEY_ERROR_RESOLUTION_ACTION_INTENT_COMPAT, it)
            putString(MediaConstants.EXTRAS_KEY_ERROR_RESOLUTION_ACTION_LABEL_COMPAT, "Open SoundBucket")
        }
    }

    private fun <T : Any> errorResult(error: SessionError, params: LibraryParams?): LibraryResult<T> =
        if (params != null) LibraryResult.ofError(error, params) else LibraryResult.ofError(error)

    private fun <T : Any> signInRequired(params: LibraryParams?): LibraryResult<T> =
        errorResult(SessionError(SessionError.ERROR_SESSION_AUTHENTICATION_EXPIRED, CarMessages.SIGN_IN, resolutionExtras()), params)

    /** A start that failed: the sentence the car shows. */
    private class CarPlaybackException(message: String) : IllegalStateException(message)

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = session

    override fun onTaskRemoved(rootIntent: Intent?) {
        val p = engine?.exo
        if (p == null || !p.playWhenReady || p.mediaItemCount == 0) stopSelf()
    }

    override fun onDestroy() {
        widget?.release()
        widget = null
        engine?.release()
        session?.release()
        engine?.exo?.release()
        scope.cancel()
        writeScope.cancel()
        session = null
        engine = null
        super.onDestroy()
    }

    private val searchCache = object : LinkedHashMap<String, List<MediaItem>>(8, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, List<MediaItem>>?) = size > 8
    }

    private suspend fun searchResults(query: String): List<MediaItem> =
        searchCache[query] ?: autoTree.search(query).also { searchCache[query] = it }

    /** Runs [block] on the service scope and hands its answer (or failure) to Media3 as a future. */
    private fun <T> future(block: suspend () -> T): ListenableFuture<T> {
        val f = SettableFuture.create<T>()
        val job = scope.launch {
            try {
                f.set(block())
            } catch (e: CancellationException) {
                f.cancel(false)
                throw e
            } catch (e: Exception) {
                f.setException(e)
            }
        }
        f.addListener({ if (f.isCancelled) job.cancel() }, com.google.common.util.concurrent.MoreExecutors.directExecutor())
        return f
    }

    /**
     * A node tapped in Android Auto (or a voice request). Music becomes a queue Media3 then sets; a book, an episode and radio
     * are started by the engine (progress, speed, resume), and the items it loaded are returned so Media3's own set is a no-op
     * in effect. A start that fails throws a [CarPlaybackException] whose sentence is what the head unit shows.
     */
    private suspend fun playFromAuto(e: PlaybackEngine, mediaId: String, voice: VoiceQuery?): MediaSession.MediaItemsWithStartPosition {
        val current = e.exo.currentMediaItem?.takeIf { Extras.kind(it) == PlayKind.Track }?.mediaId
        val play = (if (voice != null) autoTree.resolveSearch(voice, current) else autoTree.resolve(mediaId, current))
            ?: throw CarPlaybackException(CarMessages.NOT_FOUND)
        return start(e, play)
    }

    private suspend fun start(e: PlaybackEngine, play: AutoPlay): MediaSession.MediaItemsWithStartPosition {
        val offline = !network.online()
        when (play) {
            is AutoPlay.Tracks -> {
                e.beforeReplace()
                e.exo.shuffleModeEnabled = settings.musicShuffle.first()
                e.exo.repeatMode = when (settings.musicRepeat.first()) {
                    RepeatChoice.All -> androidx.media3.common.Player.REPEAT_MODE_ALL
                    RepeatChoice.One -> androidx.media3.common.Player.REPEAT_MODE_ONE
                    RepeatChoice.Off -> androidx.media3.common.Player.REPEAT_MODE_OFF
                }
                e.exo.playbackParameters = androidx.media3.common.PlaybackParameters(1f)
                return MediaSession.MediaItemsWithStartPosition(play.tracks.map { trackMediaItem(it, play.context, covers = covers) }, play.start, 0)
            }
            is AutoPlay.Book -> if (!e.playBook(play.id, autoplay = true)) throw CarPlaybackException(if (offline) CarMessages.NOT_DOWNLOADED else CarMessages.CANT_START)
            is AutoPlay.Episode -> if (!e.playEpisode(play.id, autoplay = true)) throw CarPlaybackException(if (offline) CarMessages.NOT_DOWNLOADED else CarMessages.CANT_START)
            is AutoPlay.Radio -> if (!e.startRadio(play.seed)) throw CarPlaybackException(if (offline) CarMessages.RADIO_OFFLINE else CarMessages.CANT_START)
            is AutoPlay.RestoreLast -> {
                if (!e.restoreLast()) return start(e, play.then ?: throw CarPlaybackException(CarMessages.NOTHING_TO_PLAY))
                // The saved session comes back paused; a request to play it is a request to start it.
                e.sessionPlayer.play()
            }
        }
        return loadedItems(e)
    }

    /** Runs a start, and says why it failed to the head unit as well as to Media3. */
    private fun <T> carFuture(to: MediaSession.ControllerInfo? = null, block: suspend () -> T): ListenableFuture<T> = future {
        carStartsInFlight++
        try {
            block()
        } catch (c: CancellationException) {
            throw c
        } catch (t: Exception) {
            val message = (t as? CarPlaybackException)?.message ?: CarMessages.CANT_START
            // Signed out, the sign-in error is already showing; a second error would replace it.
            if (message != CarMessages.SIGN_IN) surfaceError(CarMessages.codeFor(message), message, to)
            throw t
        } finally {
            carStartsInFlight--
        }
    }

    /** What the engine has loaded, in the shape Media3 wants back from a callback that already started playback. */
    private fun loadedItems(e: PlaybackEngine): MediaSession.MediaItemsWithStartPosition {
        val exo = e.exo
        return MediaSession.MediaItemsWithStartPosition(
            (0 until exo.mediaItemCount).map { exo.getMediaItemAt(it) }, exo.currentMediaItemIndex, exo.currentPosition,
        )
    }

    /** Remembered per connection: the answer only changes if the package's uid or signature does, which restarts the connection. */
    private val accessCache = java.util.concurrent.ConcurrentHashMap<String, ControllerAccess>()
    private val verifier by lazy { PackageManagerVerifier(packageManager) }

    private fun accessOf(session: MediaSession, controller: MediaSession.ControllerInfo): ControllerAccess {
        val notification = session.isMediaNotificationController(controller)
        if (notification) return ControllerAccess.Own
        return accessCache.getOrPut("${controller.uid}:${controller.packageName}") {
            decideControllerAccess(controller.packageName, controller.uid, packageName, controller.isTrusted, false, verifier)
        }
    }

    /** No token: nothing to play, so every caller but the app itself gets an empty library and no playback. */
    private fun signedOut(): Boolean = runCatching { tokens.tokenBlocking() }.getOrNull() == null

    private fun refused(): ListenableFuture<SessionResult> =
        Futures.immediateFuture(SessionResult(SessionError.ERROR_PERMISSION_DENIED))

    private inner class Callback(private val e: PlaybackEngine) : MediaLibrarySession.Callback {
        override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
            val access = accessOf(session, controller)
            val builder = MediaSession.ConnectionResult.AcceptedResultBuilder(session)
            // The app and trusted callers (Android Auto, the assistant) always get the full set, signed in or not: signing in later
            // must not need a reconnect. What they may do while signed out is refused in the callbacks below.
            return when (access) {
                ControllerAccess.Own, ControllerAccess.Full -> builder.setAvailableSessionCommands(
                    MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon().addSessionCommands(PlayerCommands.all.commands).build(),
                ).build()
                ControllerAccess.TransportOnly -> builder.setAvailableSessionCommands(SessionCommands.EMPTY).setAvailablePlayerCommands(TRANSPORT_ONLY).build()
            }
        }

        /** A car connecting or leaving changes which layout the platform session shows. */
        override fun onPostConnect(session: MediaSession, controller: MediaSession.ControllerInfo) = updateButtons()

        override fun onDisconnected(session: MediaSession, controller: MediaSession.ControllerInfo) {
            // The controller may still be listed while this runs: look again on the next turn.
            mainHandler.post { updateButtons() }
        }

        /** Signed out, a caller other than the app may not touch the player at all. */
        override fun onPlayerCommandRequest(session: MediaSession, controller: MediaSession.ControllerInfo, playerCommand: Int): Int =
            if (!playerCommandsAllowed(accessOf(session, controller), signedOut())) SessionResult.RESULT_ERROR_SESSION_AUTHENTICATION_EXPIRED
            else SessionResult.RESULT_SUCCESS

        override fun onSetMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
            startIndex: Int,
            startPositionMs: Long,
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> {
            val access = accessOf(mediaSession, controller)
            if (access == ControllerAccess.TransportOnly || (access != ControllerAccess.Own && signedOut())) {
                return Futures.immediateFailedFuture(SecurityException("Queue changes are not allowed for this caller"))
            }
            val tapped = mediaItems.singleOrNull()
            val search = tapped?.requestMetadata?.searchQuery
            val voiceExtras = tapped?.requestMetadata?.extras
            if (tapped != null && AutoIds.parse(tapped.mediaId) != null) {
                return carFuture(controller) { playFromAuto(e, tapped.mediaId, null) }
            }
            // "Play ..." by voice: Media3's legacy play-from-search passes no media id and the query (empty for a bare "play") in the request metadata, with what the assistant understood in the extras.
            if (tapped != null && tapped.mediaId.isEmpty() && search != null) {
                return carFuture(controller) { playFromAuto(e, "", VoiceQuery.of(search, voiceExtras)) }
            }
            e.beforeReplace()
            return super.onSetMediaItems(mediaSession, controller, mediaItems, startIndex, startPositionMs)
        }

        override fun onAddMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
        ): ListenableFuture<MutableList<MediaItem>> {
            return when (val access = accessOf(mediaSession, controller)) {
                // The app: its own items, but only sb:// URIs are ever played.
                ControllerAccess.Own -> Futures.immediateFuture(sanitizeOwnItems(mediaItems).toMutableList())
                // Anyone else: only media ids that exist in the library (Room), never a caller-supplied URI.
                else -> if (access == ControllerAccess.TransportOnly || signedOut()) {
                    Futures.immediateFailedFuture(SecurityException("Queue changes are not allowed for this caller"))
                } else {
                    future {
                        mediaItems.mapNotNull { item -> autoTree.item(item.mediaId)?.takeIf { it.localConfiguration != null } }.toMutableList()
                    }
                }
            }
        }

        override fun onCustomCommand(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
            customCommand: SessionCommand,
            args: Bundle,
        ): ListenableFuture<SessionResult> {
            val access = accessOf(session, controller)
            if (access == ControllerAccess.TransportOnly || (access != ControllerAccess.Own && signedOut())) return refused()
            val result = SettableFuture.create<SessionResult>()
            scope.launch {
                val ok = when (customCommand.customAction) {
                    PlayerCommands.PLAY_BOOK.customAction -> e.playBook(PlayerCommands.id(args), PlayerCommands.autoplay(args), PlayerCommands.startMs(args))
                    PlayerCommands.PLAY_EPISODE.customAction -> e.playEpisode(PlayerCommands.id(args), PlayerCommands.autoplay(args), PlayerCommands.startMs(args))
                    PlayerCommands.SET_SPEED.customAction -> { e.setSpeed(PlayerCommands.speed(args)); true }
                    PlayerCommands.SET_SLEEP.customAction -> { e.setSleep(PlayerCommands.sleep(args)); true }
                    PlayerCommands.START_RADIO.customAction -> e.startRadio(PlayerCommands.radio(args))
                    PlayerCommands.STOP_AUTOPLAY.customAction -> { e.stopAutoplay(); true }
                    PlayerCommands.RESTORE_LAST.customAction -> e.restoreLast()
                    PlayerCommands.SKIP_SEGMENT.customAction -> { e.skipSegment(); true }
                    PlayerCommands.UNDO_SKIP.customAction -> { e.undoSkip(); true }
                    PlayerCommands.CAR_BACK.customAction -> spokenOnly { e.sessionPlayer.seekBack() }
                    PlayerCommands.CAR_FORWARD.customAction -> spokenOnly { e.sessionPlayer.seekForward() }
                    PlayerCommands.CAR_SPEED.customAction -> spokenOnly { e.setSpeed(CarButtons.nextSpeed(e.exo.playbackParameters.speed)) }
                    PlayerCommands.CAR_LIKE.customAction -> toggleLike(e)
                    PlayerCommands.CAR_SHUFFLE.customAction -> musicOnly { e.exo.shuffleModeEnabled = !e.exo.shuffleModeEnabled }
                    PlayerCommands.CAR_REPEAT.customAction -> musicOnly {
                        e.exo.repeatMode = when (e.exo.repeatMode) {
                            Player.REPEAT_MODE_ALL -> Player.REPEAT_MODE_ONE
                            Player.REPEAT_MODE_ONE -> Player.REPEAT_MODE_OFF
                            else -> Player.REPEAT_MODE_ALL
                        }
                    }
                    else -> false
                }
                result.set(SessionResult(if (ok) SessionResult.RESULT_SUCCESS else SessionError.ERROR_UNKNOWN))
            }
            return result
        }

        /** Runs [action] when a book, episode or sermon is loaded. False (a refused command) otherwise. */
        private fun spokenOnly(action: () -> Unit): Boolean {
            if (loadedKind != PlayKind.Book && loadedKind != PlayKind.Episode) return false
            action()
            return true
        }

        private fun musicOnly(action: () -> Unit): Boolean {
            if (loadedKind != PlayKind.Track) return false
            action()
            return true
        }

        private var likeInFlight = false

        /** The heart: likes or unlikes the loaded song the way the app's own heart does (Room first, then the outbox). */
        private suspend fun toggleLike(e: PlaybackEngine): Boolean {
            if (loadedKind != PlayKind.Track) return false
            val id = e.exo.currentMediaItem?.mediaMetadata?.extras?.getString(Extras.TRACK_ID) ?: return false
            // A second tap while the first is still being written is ignored, so a double tap cannot flip it twice from the same state.
            if (likeInFlight) return true
            likeInFlight = true
            try {
                val liked = music.observeLikedIds().first()
                library.setLiked(listOf(id), liked = id !in liked)
            } finally {
                likeInFlight = false
            }
            return true
        }

        /** A Play button (a headset, the widget, Auto) pressed with nothing loaded: pick up where the listener left off. */
        override fun onPlaybackResumption(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            isForPlayback: Boolean,
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> = carFuture(controller) {
            val access = accessOf(mediaSession, controller)
            if (access == ControllerAccess.TransportOnly) throw SecurityException("Resumption is not allowed for this caller")
            if (access != ControllerAccess.Own && signedOut()) throw CarPlaybackException(CarMessages.SIGN_IN)
            if (e.exo.mediaItemCount == 0 && !e.restoreLast()) throw CarPlaybackException(CarMessages.NOTHING_TO_PLAY)
            loadedItems(e)
        }

        /** Browse and search: the app and Full callers, and only while signed in (a signed-out caller is told to sign in). */
        private fun mayBrowse(session: MediaSession, browser: MediaSession.ControllerInfo): Boolean =
            browseGate(accessOf(session, browser), signedOut()) == BrowseGate.Allow

        /** Why a browse was refused: a signed-out trusted caller is told to sign in on the phone, anyone else is simply denied. */
        private fun <T : Any> notBrowsable(session: MediaSession, browser: MediaSession.ControllerInfo, params: LibraryParams?): LibraryResult<T> =
            if (browseGate(accessOf(session, browser), signedOut()) == BrowseGate.SignIn) signInRequired(params)
            else errorResult(SessionError(SessionError.ERROR_PERMISSION_DENIED, "Not allowed"), params)

        override fun onGetLibraryRoot(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<MediaItem>> {
            if (accessOf(session, browser) == ControllerAccess.TransportOnly) {
                return Futures.immediateFuture(LibraryResult.ofError(SessionError.ERROR_PERMISSION_DENIED))
            }
            val out = LibraryParams.Builder().setExtras(autoTree.rootExtras()).build()
            // "Recent" (Auto's resume tile) gets the one item to continue; every other request gets the four tabs.
            val root = if (params?.isRecent == true) autoTree.recentRoot() else autoTree.root()
            return Futures.immediateFuture(LibraryResult.ofItem(root, out))
        }

        override fun onGetItem(session: MediaLibrarySession, browser: MediaSession.ControllerInfo, mediaId: String): ListenableFuture<LibraryResult<MediaItem>> =
            if (!mayBrowse(session, browser)) Futures.immediateFuture(notBrowsable(session, browser, null)) else future { autoTree.item(mediaId)?.let { LibraryResult.ofItem(it, null) } ?: LibraryResult.ofError<MediaItem>(SessionError.ERROR_BAD_VALUE) }

        override fun onGetChildren(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            parentId: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> = if (!mayBrowse(session, browser)) {
            Futures.immediateFuture(notBrowsable(session, browser, params))
        } else {
            if (parentId == AutoIds.ROOT) refreshTreeSoon()
            future {
                val items = autoTree.children(parentId, page, pageSize)
                if (items == null) {
                    LibraryResult.ofError<ImmutableList<MediaItem>>(SessionError.ERROR_BAD_VALUE)
                } else {
                    val hints = autoTree.extrasFor(parentId)
                    LibraryResult.ofItemList(ImmutableList.copyOf(items), hints?.let { LibraryParams.Builder().setExtras(it).build() } ?: params)
                }
            }
        }

        override fun onSearch(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            query: String,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<Void>> {
            if (!mayBrowse(session, browser)) return Futures.immediateFuture(notBrowsable(session, browser, params))
            scope.launch {
                val found = runCatching { searchResults(query) }.getOrDefault(emptyList())
                session.notifySearchResultChanged(browser, query, found.size, params)
            }
            return Futures.immediateFuture(LibraryResult.ofVoid())
        }

        override fun onGetSearchResult(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            query: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> = if (!mayBrowse(session, browser)) {
            Futures.immediateFuture(notBrowsable(session, browser, params))
        } else future {
            val all = searchResults(query)
            val from = (page.toLong() * pageSize).coerceAtMost(all.size.toLong()).toInt()
            val to = if (pageSize <= 0) all.size else (from.toLong() + pageSize).coerceAtMost(all.size.toLong()).toInt()
            LibraryResult.ofItemList(ImmutableList.copyOf(all.subList(from, to)), params)
        }
    }

    private companion object {
        /** Play, pause, skip and seek on what is queued; no queue edits and no reading of the queue. */
        val TRANSPORT_ONLY: Player.Commands = Player.Commands.Builder().addAll(
            Player.COMMAND_PLAY_PAUSE, Player.COMMAND_PREPARE, Player.COMMAND_STOP,
            Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_PREVIOUS,
            Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
            Player.COMMAND_SEEK_BACK, Player.COMMAND_SEEK_FORWARD, Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM,
            Player.COMMAND_GET_CURRENT_MEDIA_ITEM, Player.COMMAND_GET_METADATA,
        ).build()

        /** The root is refreshed at most this often while a car browses. */
        const val TREE_REFRESH_MS = 3 * 60_000L

        /** A finished sync tells the car at most this often. */
        const val TREE_NOTIFY_MIN_MS = 2 * 60_000L
    }
}
