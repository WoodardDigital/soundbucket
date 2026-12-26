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
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.OutboxWriter
import com.woodarddigital.soundbucket.core.network.PlaybackApi
import com.woodarddigital.soundbucket.core.network.TokenStore
import com.woodarddigital.soundbucket.core.player.auto.AutoBrowseTree
import com.woodarddigital.soundbucket.core.player.auto.AutoIds
import com.woodarddigital.soundbucket.core.player.auto.AutoPlay
import dagger.hilt.android.AndroidEntryPoint
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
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
        // The home-screen widget hears about player state changes from here and nowhere else (no polling).
        widget = WidgetPusher(e.sessionPlayer, { widgetSinks.all }).also { it.attach() }
        session = MediaLibrarySession.Builder(this, e.sessionPlayer, Callback(e))
            .setBitmapLoader(androidx.media3.session.CacheBitmapLoader(CoilBitmapLoader(this, imageLoader, scope)))
            .apply { openAppIntent()?.let { setSessionActivity(it) } }
            .build()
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

    /** Notification and lock-screen buttons: back and forward for spoken audio, plus Skip or Undo while skipping has something to say. */
    private fun updateButtons() {
        val s = session ?: return
        val base: List<CommandButton> = if (loadedKind == PlayKind.Track || loadedKind == null) emptyList() else skipButtons()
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
        s.setMediaButtonPreferences(ImmutableList.copyOf(base + listOfNotNull(extra)))
    }

    private fun skipButtons(): ImmutableList<CommandButton> = ImmutableList.of(
        CommandButton.Builder(CommandButton.ICON_SKIP_BACK_15)
            .setPlayerCommand(androidx.media3.common.Player.COMMAND_SEEK_BACK).setDisplayName("Back").setSlots(CommandButton.SLOT_BACK).build(),
        CommandButton.Builder(CommandButton.ICON_SKIP_FORWARD_30)
            .setPlayerCommand(androidx.media3.common.Player.COMMAND_SEEK_FORWARD).setDisplayName("Forward").setSlots(CommandButton.SLOT_FORWARD).build(),
    )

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
     * in effect.
     */
    private suspend fun playFromAuto(e: PlaybackEngine, mediaId: String, search: String?): MediaSession.MediaItemsWithStartPosition {
        val current = e.exo.currentMediaItem?.takeIf { Extras.kind(it) == PlayKind.Track }?.mediaId
        val play = (if (search != null && mediaId.isEmpty()) autoTree.resolveSearch(search, current) else autoTree.resolve(mediaId, current))
            ?: throw IllegalStateException("Nothing to play for $mediaId")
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
                return MediaSession.MediaItemsWithStartPosition(play.tracks.map { trackMediaItem(it, play.context) }, play.start, 0)
            }
            is AutoPlay.Book -> check(e.playBook(play.id, autoplay = true)) { "Could not start the book" }
            is AutoPlay.Episode -> check(e.playEpisode(play.id, autoplay = true)) { "Could not start the episode" }
            is AutoPlay.Radio -> check(e.startRadio(play.seed)) { "No radio for this" }
        }
        return loadedItems(e)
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

    private companion object {
        /** Play, pause, skip and seek on what is queued; no queue edits and no reading of the queue. */
        val TRANSPORT_ONLY: Player.Commands = Player.Commands.Builder().addAll(
            Player.COMMAND_PLAY_PAUSE, Player.COMMAND_PREPARE, Player.COMMAND_STOP,
            Player.COMMAND_SEEK_TO_NEXT, Player.COMMAND_SEEK_TO_PREVIOUS,
            Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM, Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM,
            Player.COMMAND_SEEK_BACK, Player.COMMAND_SEEK_FORWARD, Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM,
            Player.COMMAND_GET_CURRENT_MEDIA_ITEM, Player.COMMAND_GET_METADATA,
        ).build()
    }

    private inner class Callback(private val e: PlaybackEngine) : MediaLibrarySession.Callback {
        override fun onConnect(session: MediaSession, controller: MediaSession.ControllerInfo): MediaSession.ConnectionResult {
            val access = accessOf(session, controller)
            val builder = MediaSession.ConnectionResult.AcceptedResultBuilder(session)
            return when {
                access == ControllerAccess.Own -> builder.setAvailableSessionCommands(
                    MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon().addSessionCommands(PlayerCommands.all.commands).build(),
                ).build()
                signedOut() -> builder.setAvailableSessionCommands(
                    if (access == ControllerAccess.Full) MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS else SessionCommands.EMPTY,
                ).setAvailablePlayerCommands(Player.Commands.EMPTY).build()
                access == ControllerAccess.Full -> builder.setAvailableSessionCommands(
                    MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon().addSessionCommands(PlayerCommands.all.commands).build(),
                ).build()
                else -> builder.setAvailableSessionCommands(SessionCommands.EMPTY).setAvailablePlayerCommands(TRANSPORT_ONLY).build()
            }
        }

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
            if (tapped != null && (AutoIds.parse(tapped.mediaId) != null || (tapped.mediaId.isEmpty() && search != null))) {
                return future { playFromAuto(e, tapped.mediaId, search) }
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
                    else -> false
                }
                result.set(SessionResult(if (ok) SessionResult.RESULT_SUCCESS else SessionError.ERROR_UNKNOWN))
            }
            return result
        }

        /** A Play button (a headset, the widget, Auto) pressed with nothing loaded: pick up where the listener left off. */
        override fun onPlaybackResumption(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            isForPlayback: Boolean,
        ): ListenableFuture<MediaSession.MediaItemsWithStartPosition> = future {
            val access = accessOf(mediaSession, controller)
            check(access == ControllerAccess.Own || (access == ControllerAccess.Full && !signedOut())) { "Resumption is not allowed for this caller" }
            check(e.exo.mediaItemCount > 0 || e.restoreLast()) { "Nothing to resume" }
            loadedItems(e)
        }

        /** Browse and search: the app and Full callers, and only while signed in (a signed-out caller sees an empty library). */
        private fun mayBrowse(session: MediaSession, browser: MediaSession.ControllerInfo): Boolean =
            when (accessOf(session, browser)) {
                ControllerAccess.Own -> true
                ControllerAccess.Full -> !signedOut()
                ControllerAccess.TransportOnly -> false
            }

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
            if (!mayBrowse(session, browser)) Futures.immediateFuture(LibraryResult.ofError(SessionError.ERROR_PERMISSION_DENIED)) else future { autoTree.item(mediaId)?.let { LibraryResult.ofItem(it, null) } ?: LibraryResult.ofError<MediaItem>(SessionError.ERROR_BAD_VALUE) }

        override fun onGetChildren(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            parentId: String,
            page: Int,
            pageSize: Int,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> = if (accessOf(session, browser) == ControllerAccess.TransportOnly) {
            Futures.immediateFuture(LibraryResult.ofError(SessionError.ERROR_PERMISSION_DENIED))
        } else if (signedOut() && accessOf(session, browser) != ControllerAccess.Own) {
            Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.of(), params))
        } else future {
            val items = autoTree.children(parentId, page, pageSize)
            if (items == null) {
                LibraryResult.ofError<ImmutableList<MediaItem>>(SessionError.ERROR_BAD_VALUE)
            } else {
                val hints = autoTree.extrasFor(parentId)
                LibraryResult.ofItemList(ImmutableList.copyOf(items), hints?.let { LibraryParams.Builder().setExtras(it).build() } ?: params)
            }
        }

        override fun onSearch(
            session: MediaLibrarySession,
            browser: MediaSession.ControllerInfo,
            query: String,
            params: LibraryParams?,
        ): ListenableFuture<LibraryResult<Void>> {
            if (!mayBrowse(session, browser)) return Futures.immediateFuture(LibraryResult.ofError(SessionError.ERROR_PERMISSION_DENIED))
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
            Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.of(), params))
        } else future {
            val all = searchResults(query)
            val from = (page.toLong() * pageSize).coerceAtMost(all.size.toLong()).toInt()
            val to = if (pageSize <= 0) all.size else (from.toLong() + pageSize).coerceAtMost(all.size.toLong()).toInt()
            LibraryResult.ofItemList(ImmutableList.copyOf(all.subList(from, to)), params)
        }
    }
}
