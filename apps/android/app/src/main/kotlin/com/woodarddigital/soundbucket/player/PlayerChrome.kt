package com.woodarddigital.soundbucket.player

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.runtime.Composable
import com.woodarddigital.soundbucket.core.designsystem.songCount
import com.woodarddigital.soundbucket.music.collectOffline
import com.woodarddigital.soundbucket.music.collectLiked
import com.woodarddigital.soundbucket.music.RADIO_OFFLINE_HINT
import com.woodarddigital.soundbucket.music.MenuSheet
import com.woodarddigital.soundbucket.music.MenuEntry
import com.woodarddigital.soundbucket.music.LocalLibraryUi
import com.woodarddigital.soundbucket.music.AddToPlaylistSheet
import com.woodarddigital.soundbucket.music.AddTarget
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbMenuItem
import com.woodarddigital.soundbucket.core.designsystem.SbMenuSheet
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatClock
import com.woodarddigital.soundbucket.core.data.Online
import com.woodarddigital.soundbucket.core.model.Bookmark
import com.woodarddigital.soundbucket.core.model.SegmentCategories
import com.woodarddigital.soundbucket.core.model.SegmentReportReasons
import com.woodarddigital.soundbucket.core.player.SkipUiState
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.player.PlayKind
import com.woodarddigital.soundbucket.core.player.PlayerClient
import com.woodarddigital.soundbucket.core.player.PlayerState
import kotlinx.coroutines.launch

/** The mini player, drawn above the navigation while something is loaded and the full player is closed. */
@Composable
fun PlayerDock(client: PlayerClient, expanded: Boolean, onOpen: () -> Unit, skip: Pair<Long, Long>, modifier: Modifier = Modifier) {
    val state by client.state.collectAsStateWithLifecycle()
    if (!state.loaded || expanded) return
    val position by rememberPlayerPosition(client, state)
    MiniPlayer(state, position, client, onOpen, modifier, skipForwardSeconds = (skip.second / 1000).toInt())
}

private enum class Sheet { None, Speed, Sleep, Chapters, Bookmarks, Queue, More, AddToPlaylist, AddQueueToPlaylist, SkipMenu }

/**
 * The full player: slides up over the screen content (the tab bar stays visible), closes with Back or any tab. It shows the book, episode or music layout for what is
 * loaded, and owns the sheets (chapters, speed, sleep, bookmarks, queue) and the snackbar for notices.
 */
@Composable
fun BoxScope.PlayerOverlay(
    vm: PlayerViewModel,
    expanded: Boolean,
    onCollapse: () -> Unit,
    onAlbum: (String) -> Unit,
    onArtist: (String) -> Unit,
) {
    val client = vm.client
    val state by client.state.collectAsStateWithLifecycle()
    val skip by vm.skip.collectAsStateWithLifecycle()
    val skipUi by client.skip.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    var sheet by remember { mutableStateOf(Sheet.None) }
    var editing by remember { mutableStateOf<Bookmark?>(null) }
    val shareUi = com.woodarddigital.soundbucket.shares.LocalShareUi.current
    val sharing = com.woodarddigital.soundbucket.shares.shareEnabled()

    BackHandler(enabled = expanded) { onCollapse() }
    // A closed player has no sheet and nothing to read the position for.
    LaunchedEffect(expanded) { if (!expanded) sheet = Sheet.None }

    // Notices ("Couldn't play X, skipped") and the other-device prompt, shown whether or not the full player is open.
    LaunchedEffect(client) {
        client.notices.collect { text ->
            snackbar.currentSnackbarData?.dismiss()
            snackbar.showSnackbar(text, duration = SnackbarDuration.Short)
        }
    }
    // "Skipped sponsor. Undo" for as long as the engine offers it (five seconds); the engine clears it, which closes the snackbar.
    LaunchedEffect(skipUi.undo?.segmentId) {
        val u = skipUi.undo ?: return@LaunchedEffect
        snackbar.currentSnackbarData?.dismiss()
        val r = snackbar.showSnackbar("Skipped ${SegmentCategories.noun(u.category)}", actionLabel = "Undo", duration = SnackbarDuration.Indefinite)
        if (r == SnackbarResult.ActionPerformed) client.undoSkip()
    }
    val other by client.otherDevice.collectAsState()
    LaunchedEffect(other) {
        val p = other ?: return@LaunchedEffect
        snackbar.currentSnackbarData?.dismiss()
        val r = snackbar.showSnackbar("Continue from ${formatClock(p.positionMs)} (other device)?", actionLabel = "Continue", duration = SnackbarDuration.Long)
        if (r == SnackbarResult.ActionPerformed) client.seekTo(p.positionMs)
        client.dismissOtherDevice()
    }

    AnimatedVisibility(
        visible = expanded && state.loaded,
        enter = slideInVertically { it },
        exit = slideOutVertically { it },
        modifier = Modifier.align(Alignment.BottomCenter),
    ) {
        val position by rememberPlayerPosition(client, state)
        Box(Modifier.fillMaxSize().background(SbTheme.colors.bg)) {
            val extrasSpoken = SpokenExtras(
                onSpeed = { sheet = Sheet.Speed },
                onSleep = { sheet = Sheet.Sleep },
                onBookmark = {
                    if (vm.addBookmark() != null) {
                        scope.launch {
                            snackbar.currentSnackbarData?.dismiss()
                            snackbar.showSnackbar("Bookmark added at ${formatClock(client.positionMs())}", duration = SnackbarDuration.Short)
                        }
                    }
                },
                onBookmarks = { sheet = Sheet.Bookmarks },
                onChapters = { sheet = Sheet.Chapters },
                onSkipMenu = { sheet = Sheet.SkipMenu },
                onShare = if (sharing) ({ shareUi.openLoaded(state) }) else null,
            )
            val backSeconds = (skip.first / 1000).toInt()
            val forwardSeconds = (skip.second / 1000).toInt()
            when (state.kind) {
                PlayKind.Book -> BookPlayerContent(state, position, client, onCollapse, extrasSpoken, skipBackSeconds = backSeconds, skipForwardSeconds = forwardSeconds)
                PlayKind.Episode -> EpisodePlayerContent(state, position, client, onCollapse, extrasSpoken, skipBackSeconds = backSeconds, skipForwardSeconds = forwardSeconds, skip = skipUi)
                PlayKind.Track -> MusicPlayerContent(
                    state, position, client, onCollapse,
                    MusicExtras(
                        onQueue = { sheet = Sheet.Queue },
                        onMore = { sheet = Sheet.More },
                        onArtist = { state.artistId?.let { onCollapse(); onArtist(it) } },
                        onAddToPlaylist = { sheet = Sheet.AddToPlaylist },
                    ),
                )
                null -> Unit
            }
        }
    }
    SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter).padding(bottom = if (expanded) 16.dp else 72.dp))

    if (expanded) PlayerSheets(vm, state, skipUi, sheet, { sheet = Sheet.None }, onAlbum, onArtist, onCollapse, { editing = it }, snackbar, { sheet = it })
    editing?.let { b ->
        BookmarkNoteDialog(b.note, onSave = { vm.editBookmark(b, it); editing = null }, onDismiss = { editing = null })
    }
}

@Composable
private fun PlayerSheets(
    vm: PlayerViewModel,
    state: PlayerState,
    skipUi: SkipUiState,
    sheet: Sheet,
    onClose: () -> Unit,
    onAlbum: (String) -> Unit,
    onArtist: (String) -> Unit,
    onCollapse: () -> Unit,
    onEdit: (Bookmark) -> Unit,
    snackbar: SnackbarHostState,
    onNext: (Sheet) -> Unit,
) {
    val client = vm.client
    val scope = rememberCoroutineScope()
    when (sheet) {
        Sheet.None -> Unit
        Sheet.Speed -> PlayerSheet(onClose) { SpeedSheetContent(state.speed, onPick = { client.setSpeed(it); onClose() }) }
        Sheet.Sleep -> PlayerSheet(onClose) {
            SleepSheetContent(state.sleep, hasChapters = state.chapters.isNotEmpty(), onPick = { client.setSleep(it); onClose() })
        }
        Sheet.Chapters -> PlayerSheet(onClose) {
            val position = client.positionMs()
            val chapters = state.chapters
            ChaptersSheetContent(chapters, state.book?.chapterIndexAt(position) ?: -1, onPick = { ch ->
                client.seekTo(ch.startMs)
                client.play()
                onClose()
            })
        }
        Sheet.Bookmarks -> PlayerSheet(onClose) {
            val bookId = state.bookId
            val list by (bookId?.let { vm.bookmarks(it) } ?: kotlinx.coroutines.flow.flowOf(emptyList())).collectAsState(emptyList())
            BookmarksSheetContent(
                bookmarks = list,
                chapters = state.chapters,
                now = System.currentTimeMillis(),
                onJump = { client.seekTo(it.positionMs); client.play(); onClose() },
                onEdit = { onEdit(it) },
                onDelete = { b ->
                    vm.deleteBookmark(b)
                    scope.launch {
                        snackbar.currentSnackbarData?.dismiss()
                        val r = snackbar.showSnackbar("Bookmark deleted", actionLabel = "Undo", duration = SnackbarDuration.Short)
                        if (r == SnackbarResult.ActionPerformed) vm.undoDelete(b)
                    }
                },
                onAdd = {
                    vm.addBookmark()
                    scope.launch { snackbar.showSnackbar("Bookmark added at ${formatClock(client.positionMs())}", duration = SnackbarDuration.Short) }
                },
            )
        }
        Sheet.Queue -> PlayerSheet(onClose) {
            QueueSheetContent(
                queue = state.queue,
                currentIndex = state.queueIndex,
                upNext = state.upNext,
                onJump = { client.jumpTo(it.index) },
                onRemove = { client.removeFromQueue(it.index) },
                onMove = client::moveInQueue,
                canReorder = !state.shuffle,
                onAddToPlaylist = if (state.queue.isNotEmpty()) ({ onNext(Sheet.AddQueueToPlaylist) }) else null,
            )
        }
        Sheet.AddToPlaylist -> state.trackId?.let { id ->
            AddToPlaylistSheet(AddTarget.Tracks(listOf(id), state.title), onClose)
        } ?: onClose()
        Sheet.AddQueueToPlaylist -> AddToPlaylistSheet(
            AddTarget.Tracks(state.queue.map { it.trackId }, "${songCount(state.queue.size)} from the queue"), onClose,
        )
        Sheet.More -> MoreMenu(state, client, onClose, onAlbum, onArtist, onCollapse, onNext)
        Sheet.SkipMenu -> {
            val active = skipUi.active
            if (active == null) onClose() else MenuSheet(skipMenuEntries { kind, reason ->
                scope.launch {
                    snackbar.currentSnackbarData?.dismiss()
                    when (val r = vm.flagSegment(active.episodeId, active.segmentId, kind, reason)) {
                        is Online.Ok -> {
                            val text = if (kind == "off") "Turned off this segment" else "Thanks, reported"
                            val res = snackbar.showSnackbar(text, actionLabel = if (kind == "off") "Undo" else null, duration = SnackbarDuration.Short)
                            if (res == SnackbarResult.ActionPerformed) vm.unflagSegment(active.episodeId, active.segmentId)
                        }
                        Online.Offline -> snackbar.showSnackbar("You're offline. Try again when you're connected.", duration = SnackbarDuration.Short)
                        is Online.Failed -> snackbar.showSnackbar("Couldn't send that. Try again.", duration = SnackbarDuration.Short)
                    }
                }
            }, onClose)
        }
    }
}

/**
 * Android 13 and later need the notification permission for the playback notification (lock screen controls). Ask once,
 * the first time something plays; playback works either way.
 */
@Composable
fun NotificationPermissionEffect(isPlaying: Boolean) {
    if (android.os.Build.VERSION.SDK_INT < 33) return
    val context = androidx.compose.ui.platform.LocalContext.current
    val launcher = androidx.activity.compose.rememberLauncherForActivityResult(androidx.activity.result.contract.ActivityResultContracts.RequestPermission()) { }
    var asked by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(isPlaying) {
        if (isPlaying && !asked) {
            asked = true
            val granted = androidx.core.content.ContextCompat.checkSelfPermission(context, android.Manifest.permission.POST_NOTIFICATIONS) ==
                android.content.pm.PackageManager.PERMISSION_GRANTED
            if (!granted) runCatching { launcher.launch(android.Manifest.permission.POST_NOTIFICATIONS) }
        }
    }
}

/**
 * The music player's More menu: add to playlist, like, start radio, go to album and artist, and the account's "Autoplay
 * similar music" setting (it saves on the phone and syncs).
 */
@Composable
private fun MoreMenu(
    state: PlayerState,
    client: PlayerClient,
    onClose: () -> Unit,
    onAlbum: (String) -> Unit,
    onArtist: (String) -> Unit,
    onCollapse: () -> Unit,
    onNext: (Sheet) -> Unit,
) {
    val ui = LocalLibraryUi.current
    val liked = ui.collectLiked()
    val offline = ui.collectOffline()
    val autoplay by ui.autoplay.collectAsState()
    val shareUi = com.woodarddigital.soundbucket.shares.LocalShareUi.current
    val sharing = com.woodarddigital.soundbucket.shares.shareEnabled()
    val nfcUi = com.woodarddigital.soundbucket.nfc.LocalNfcUi.current
    val track = state.trackId
    val isLiked = track != null && track in liked
    val entries = buildList {
        if (track != null) {
            add(MenuEntry("Add to playlist", SbIcon.Playlist, closes = false, tag = "more_add") { onNext(Sheet.AddToPlaylist) })
            add(
                MenuEntry(if (isLiked) "Remove from Liked Songs" else "Like", if (isLiked) SbIcon.HeartFilled else SbIcon.Heart, tag = "more_like") {
                    ui.write({ setLiked(listOf(track), !isLiked) })
                },
            )
            add(
                MenuEntry("Start radio", SbIcon.Radio, enabled = !offline, hint = if (offline) RADIO_OFFLINE_HINT else null, tag = "more_radio") {
                    client.startRadio(RadioSeed("track", track))
                },
            )
        }
        if (sharing && track != null) {
            add(MenuEntry(com.woodarddigital.soundbucket.shares.ShareActionLabel, SbIcon.Share, tag = "more_share") { shareUi.openLoaded(state) })
        }
        if (nfcUi.available && track != null) {
            add(MenuEntry(com.woodarddigital.soundbucket.nfc.NfcText.ActionLabel, SbIcon.Radio, tag = "more_nfc") { nfcUi.openLoaded(state) })
        }
        state.albumId?.takeIf { it.isNotEmpty() }?.let { add(MenuEntry("Go to album", SbIcon.Album, tag = "more_album") { onCollapse(); onAlbum(it) }) }
        state.artistId?.let { add(MenuEntry("Go to artist", SbIcon.User, tag = "more_artist") { onCollapse(); onArtist(it) }) }
        add(
            MenuEntry(
                if (autoplay) "Autoplay similar music: on" else "Autoplay similar music: off", SbIcon.Radio,
                hint = "When an album or playlist ends", tag = "more_autoplay",
            ) { ui.write({ setMusicAutoplay(!autoplay) }) },
        )
    }
    MenuSheet(entries, onClose)
}

/**
 * The flag menu for the segment the Skip button shows (spec 7.1 rule 8): turn it off for this member, or report it. A report
 * also hides it for the reporter; enough reports hide it for everyone.
 */
internal fun skipMenuEntries(onFlag: (kind: String, reason: String?) -> Unit): List<MenuEntry> = buildList {
    add(MenuEntry("Turn off this segment", SbIcon.EyeOff, tag = "skip_off") { onFlag("off", null) })
    SegmentReportReasons.all.forEach { (wire, label) ->
        add(MenuEntry("Report: $label", SbIcon.Alert, tag = "skip_report_$wire") { onFlag("report", wire) })
    }
}
