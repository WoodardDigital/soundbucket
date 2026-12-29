package com.woodarddigital.soundbucket.music

import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.home.pinToHomeEntries
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.Flow
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.downloads.AutoRuleCard
import com.woodarddigital.soundbucket.downloads.DownloadButton
import com.woodarddigital.soundbucket.downloads.DownloadNote
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.foundation.clickable
import com.woodarddigital.soundbucket.core.data.Online
import com.woodarddigital.soundbucket.core.data.WriteResult
import com.woodarddigital.soundbucket.core.model.SmartRules
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatAlbumLength
import com.woodarddigital.soundbucket.core.designsystem.songCount
import com.woodarddigital.soundbucket.core.model.PlaylistDetail
import com.woodarddigital.soundbucket.core.network.CoverSize
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.player.QueueContext
import com.woodarddigital.soundbucket.player.LocalPlayerUi

data class PlaylistUiState(
    val load: DetailState<PlaylistDetail> = DetailState.Loading,
    val refreshing: Boolean = false,
)

/** `12 songs · 47 min` (the length only when known). */
fun playlistMeta(d: PlaylistDetail): String {
    val count = songCount(d.trackCount)
    return if (d.durationMs > 0) "$count · ${formatAlbumLength(d.durationMs)}" else count
}

fun unavailableWarning(count: Int): String =
    "$count unavailable. Some songs are not available right now. They'll return if the files come back."

fun playlistEmptyText(smart: Boolean): String =
    if (smart) "No songs match these rules yet." else "Nothing here yet. Add songs from an album or the Songs tab."

@HiltViewModel
class PlaylistViewModel @Inject constructor(
    private val repo: MusicRepository,
    handle: SavedStateHandle,
) : ViewModel() {
    private val id: String = checkNotNull(handle["id"])
    private val result = MutableStateFlow<RefreshResult?>(null)
    private val refreshing = MutableStateFlow(false)

    private val virtual = id == DOWNLOADED_PLAYLIST_ID

    /** The virtual "Downloaded" playlist is built from the files on this phone; everything else comes from the cache. */
    private val source: Flow<PlaylistDetail?> =
        if (virtual) repo.observeDownloadedTracks().map { tracks ->
            PlaylistDetail(id, "Downloaded", tracks.size, tracks.sumOf { it.durationMs }, kind = DOWNLOADED_PLAYLIST_ID, tracks = tracks)
        } else repo.observePlaylist(id)

    val state: StateFlow<PlaylistUiState> = combine(source, result, refreshing) { detail, res, busy ->
        // The playlist row from the list has no songs until its own page was fetched.
        val usable = detail?.takeIf { it.tracks.isNotEmpty() || it.trackCount == 0 || res is RefreshResult.Ok }
        PlaylistUiState(detailState(usable, res, "playlist", "Couldn't load this playlist"), busy)
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), PlaylistUiState())

    init {
        load(force = false)
    }

    private fun load(force: Boolean) {
        if (virtual) {
            // Local only: nothing to ask the server.
            result.value = RefreshResult.Ok(refreshed = false)
            return
        }
        viewModelScope.launch {
            refreshing.value = force
            result.value = repo.refreshPlaylist(id, force)
            refreshing.value = false
        }
    }

    fun refresh() = load(force = true)

    fun retry() {
        result.value = null
        load(force = true)
    }
}

@Composable
fun PlaylistScreen(onBack: () -> Unit, viewModel: PlaylistViewModel = hiltViewModel()) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val player = LocalPlayerUi.current
    val playlist = (state.load as? DetailState.Ready)?.data
    PlaylistContent(
        state, onBack,
        onPlayerSoon = { t ->
            if (playlist != null) player.playTracks(playlist.tracks, QueueContext("playlist", playlist.id, playlist.name), startTrackId = t?.id, open = t == null)
        },
        onRefresh = viewModel::refresh,
        onRetry = viewModel::retry,
    )
}

/** Test tags of the playlist page. */
object PlaylistPageTags {
    const val More = "playlist_more"
    const val Handle = "playlist_drag_handle"
    const val Undo = "Undo"
}

@Composable
fun PlaylistContent(
    state: PlaylistUiState,
    onBack: () -> Unit,
    /** A tapped song, or null for the Play button (from the top). */
    onPlayerSoon: (TrackSummary?) -> Unit,
    onRefresh: () -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = SbTheme.colors
    val snackbar = rememberMusicSnackbar()
    Box(modifier.fillMaxSize()) {
        SbScreenScaffold("Playlist", Modifier, onBack = onBack, onRefresh = onRefresh, refreshing = state.refreshing) {
            when (val load = state.load) {
                is DetailState.Ready -> PlaylistBody(load, onBack, onPlayerSoon, snackbar)
                else -> MusicDetailStatus(
                    load, onRetry, onBack,
                    notFound = "Playlist not found",
                    offlineBody = "This playlist isn't saved on this phone.",
                )
            }
        }
        MusicSnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
    }
}

@Composable
private fun PlaylistBody(load: DetailState.Ready<PlaylistDetail>, onBack: () -> Unit, onPlayerSoon: (TrackSummary?) -> Unit, snackbar: MusicSnackbar) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    val d = load.data
    val smart = d.kind == "smart"
    val virtual = d.id == DOWNLOADED_PLAYLIST_ID
    // Songs can be added, removed and reordered on a manual playlist, offline too: the edit is saved on the phone first.
    val editable = !virtual && !smart
    // The order on screen while a song is being dragged; it follows the saved order otherwise.
    val order = remember(d.id) { mutableStateListOf<TrackSummary>() }
    var dragging by remember { mutableStateOf(false) }
    LaunchedEffect(d.tracks, dragging) { if (!dragging) { order.clear(); order.addAll(d.tracks) } }
    val lazy = rememberLazyListState()
    val scope = rememberCoroutineScope()

    fun commit() { ui.write({ reorderPlaylist(d.id, order.map { it.id }) }) }
    fun move(from: Int, to: Int) {
        if (to !in order.indices || from !in order.indices) return
        order.add(to, order.removeAt(from))
        commit()
    }
    fun remove(t: TrackSummary) {
        ui.write({ removeFromPlaylist(d.id, t.id) })
        scope.launch {
            snackbar.host.currentSnackbarData?.dismiss()
            val r = snackbar.host.showSnackbar("Removed ${t.title}", actionLabel = PlaylistPageTags.Undo)
            if (r == androidx.compose.material3.SnackbarResult.ActionPerformed) ui.write({ addToPlaylist(d.id, listOf(t.id)) })
        }
    }

    Column(Modifier.fillMaxSize()) {
        MusicNoticeBanner(load.notice)
        LazyColumn(Modifier.fillMaxSize(), lazy, contentPadding = PaddingValues(bottom = 24.dp)) {
            item(key = "hero") {
                MusicHero(d.name) { m -> MusicPlaylistArt(d.name, d.coverAlbumId, d.coverHash, m, size = CoverSize.Full) }
            }
            item(key = "body") {
                Column(Modifier.padding(horizontal = 16.dp)) {
                    Text(d.name, color = c.text, style = MaterialTheme.typography.headlineSmall)
                    if (smart) {
                        Box(
                            Modifier
                                .padding(top = 6.dp)
                                .clip(RoundedCornerShape(50))
                                .background(c.chip)
                                .padding(horizontal = 10.dp, vertical = 3.dp),
                        ) { Text("Smart", color = c.accentText, fontSize = 12.sp, fontWeight = FontWeight.Bold) }
                    }
                    Text(playlistMeta(d), Modifier.padding(top = 4.dp), color = c.muted, fontSize = 13.sp)
                    if (d.unavailableCount > 0) {
                        Row(
                            Modifier
                                .padding(top = 10.dp)
                                .fillMaxWidth()
                                .background(c.surface, RoundedCornerShape(8.dp))
                                .border(1.dp, c.warn, RoundedCornerShape(8.dp))
                                .padding(12.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            SbIconView(SbIcon.Alert, c.warn, size = 18.dp)
                            Text(unavailableWarning(d.unavailableCount), color = c.text2, fontSize = 13.sp)
                        }
                    }
                    // A download is of a saved playlist; the virtual "Downloaded" list is already on the phone.
                    val downloadable = !virtual && d.tracks.any { it.canDownload }
                    if (!virtual) DownloadNote(DownloadKind.PLAYLIST, d.id, "playlist", downloadable)
                    Row(
                        Modifier.fillMaxWidth().padding(top = 14.dp, bottom = 8.dp),
                        horizontalArrangement = Arrangement.Start,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (!virtual) DownloadButton(DownloadKind.PLAYLIST, d.id, downloadable, d.name)
                        if (!virtual) PlaylistMenu(d, onBack)
                        // Keeps Play on the right whether or not the download button shows.
                        Spacer(Modifier.weight(1f))
                        MusicPlayButton("Play playlist", { onPlayerSoon(null) }, enabled = d.tracks.isNotEmpty())
                    }
                    if (downloadable) AutoRuleCard(AutoRuleKind.PLAYLIST, d.id, d.name, Modifier.padding(bottom = 8.dp))
                }
            }
            if (d.tracks.isEmpty()) {
                item(key = "empty") { SbEmptyState(playlistEmptyText(smart), modifier = Modifier.padding(top = 16.dp)) }
            } else {
                itemsIndexed(order.toList(), key = { _, t -> t.id }) { index, t ->
                    MusicTrackRow(
                        t, liked = null, onClick = { onPlayerSoon(t) },
                        modifier = Modifier.animateItem(),
                        playlist = if (editable) {
                            PlaylistRowActions(
                                onRemove = { remove(t) },
                                onMoveUp = if (index > 0) ({ move(index, index - 1) }) else null,
                                onMoveDown = if (index < order.lastIndex) ({ move(index, index + 1) }) else null,
                            )
                        } else null,
                        dragHandle = if (editable) {
                            { DragHandle(lazy, t.id, order, onStart = { dragging = true }, onEnd = { dragging = false; commit() }) }
                        } else null,
                    )
                }
            }
        }
    }
}

/**
 * The grip at the end of a song row: drag it up or down and the row follows your finger; the others make room. The new
 * order is saved when you let go (the list on screen was already changed).
 */
@Composable
private fun DragHandle(lazy: androidx.compose.foundation.lazy.LazyListState, key: String, order: androidx.compose.runtime.snapshots.SnapshotStateList<TrackSummary>, onStart: () -> Unit, onEnd: () -> Unit) {
    val c = SbTheme.colors
    Box(
        Modifier
            .size(44.dp)
            .testTag(PlaylistPageTags.Handle)
            .semantics { contentDescription = "Reorder" }
            .pointerInput(key) {
                var carried = 0f
                detectDragGestures(
                    onDragStart = { carried = 0f; onStart() },
                    onDragEnd = onEnd,
                    onDragCancel = onEnd,
                ) { change, drag ->
                    change.consume()
                    carried += drag.y
                    val from = order.indexOfFirst { it.id == key }
                    if (from < 0) return@detectDragGestures
                    // Row height from the neighbour that the drag is moving over (all rows are alike).
                    val info = lazy.layoutInfo.visibleItemsInfo.firstOrNull { it.key == key } ?: return@detectDragGestures
                    val step = info.size.toFloat().coerceAtLeast(1f)
                    while (carried > step / 2 && from + 1 < order.size) {
                        order.add(from + 1, order.removeAt(from)); carried -= step; return@detectDragGestures
                    }
                    while (carried < -step / 2 && from - 1 >= 0) {
                        order.add(from - 1, order.removeAt(from)); carried += step; return@detectDragGestures
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) { SbIconView(SbIcon.Menu, c.dim, size = 20.dp) }
}

/** The playlist's own menu: rename, cover, delete; a smart playlist adds edit rules, reshuffle and save as playlist. */
@Composable
private fun PlaylistMenu(d: PlaylistDetail, onBack: () -> Unit) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    val nav = LocalMusicNav.current
    val scope = rememberCoroutineScope()
    val offline = ui.collectOffline()
    var menu by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf(false) }
    var cover by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf(false) }
    val smart = d.kind == "smart"
    val sharePlaylist = com.woodarddigital.soundbucket.shares.playlistShareEnabled()
    val shareUi = com.woodarddigital.soundbucket.shares.LocalShareUi.current
    val pin = pinToHomeEntries(Pin.playlist(d.id))
    val nfc = com.woodarddigital.soundbucket.nfc.nfcTagEntries(com.woodarddigital.soundbucket.nfc.playlistNfcTarget(d.id, d.name, d.coverAlbumId, d.coverHash))
    val rules = remember(d.rules) { d.rules?.let { runCatching { SoundBucketJson.decodeFromJsonElement(SmartRules.serializer(), it) }.getOrNull() } }
    Box(
        Modifier.size(44.dp).clickable(role = Role.Button) { menu = true }.semantics { contentDescription = "More options" }.testTag(PlaylistPageTags.More),
        contentAlignment = Alignment.Center,
    ) { SbIconView(SbIcon.More, c.muted, size = 22.dp) }
    if (menu) {
        MenuSheet(
            buildList {
                add(MenuEntry("Rename", SbIcon.Edit, closes = false, tag = "pl_rename") { menu = false; renaming = true })
                add(MenuEntry("Choose cover", SbIcon.Album, closes = false, tag = "pl_cover") { menu = false; cover = true })
                if (smart) {
                    add(MenuEntry("Edit rules", SbIcon.Settings, closes = false, tag = "pl_rules") { menu = false; editing = true })
                    if (rules?.sort?.field == "random") {
                        add(MenuEntry("Reshuffle", SbIcon.Shuffle, enabled = !offline, tag = "pl_reshuffle") {
                            scope.launch {
                                ui.say(when (val r = ui.online.reshufflePlaylist(d.id)) {
                                    is Online.Ok -> "Reshuffled"
                                    Online.Offline -> "You're offline"
                                    is Online.Failed -> "Couldn't reshuffle. Try again."
                                })
                            }
                        })
                    }
                    add(MenuEntry("Save as playlist", SbIcon.Playlist, enabled = !offline, tag = "pl_freeze") {
                        scope.launch {
                            when (val r = ui.online.freezePlaylist(d.id)) {
                                is Online.Ok -> { ui.say("Saved as ${r.value.name}"); nav.onPlaylist(r.value.id) }
                                Online.Offline -> ui.say("You're offline")
                                is Online.Failed -> ui.say(
                                    when (r.code) {
                                        "playlist_limit" -> "You have reached the playlist limit."
                                        "name_taken" -> "You already have a playlist with that name."
                                        else -> "Couldn't save as a playlist. Try again."
                                    },
                                )
                            }
                        }
                    })
                }
                if (sharePlaylist) {
                    com.woodarddigital.soundbucket.shares.playlistShareTarget(
                        d.id, d.name, d.tracks.size, d.tracks, true, d.coverAlbumId, d.coverHash,
                    )?.let { target ->
                        add(MenuEntry(com.woodarddigital.soundbucket.shares.SharePlaylistLabel, SbIcon.Share, tag = "pl_share") { shareUi.open(target) })
                    }
                }
                addAll(nfc)
                addAll(pin)
                add(MenuEntry("Delete playlist", SbIcon.Trash, destructive = true, closes = false, tag = "pl_delete") { menu = false; deleting = true })
            },
            onDismiss = { menu = false },
            title = d.name,
        )
    }
    if (renaming) {
        PlaylistNameDialog("Rename playlist", d.name, "Rename", onDismiss = { renaming = false }) { name, onError ->
            ui.write({ renamePlaylist(d.id, name) }) { r ->
                when (r) {
                    is WriteResult.Rejected -> onError(r.message)
                    is WriteResult.Ok -> renaming = false
                }
            }
        }
    }
    if (deleting) {
        DeletePlaylistDialog(d.name, onDismiss = { deleting = false }) {
            deleting = false
            ui.write({ deletePlaylist(d.id) }) { onBack() }
        }
    }
    if (cover) PlaylistCoverSheet(d.id, d.coverAlbumId, d.tracks, onDismiss = { cover = false })
    if (editing) SmartPlaylistSheet(SmartPlaylistTarget(d.id, d.name, rules), onDismiss = { editing = false })
}
