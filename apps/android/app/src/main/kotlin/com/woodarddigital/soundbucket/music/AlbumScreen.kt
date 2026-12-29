package com.woodarddigital.soundbucket.music

import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.home.PinToHomeMoreButton
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.downloads.DownloadButton
import com.woodarddigital.soundbucket.downloads.DownloadNote
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.ThemeName
import com.woodarddigital.soundbucket.core.designsystem.albumTypeWord
import com.woodarddigital.soundbucket.core.designsystem.formatAlbumLength
import com.woodarddigital.soundbucket.core.designsystem.formatTrackTime
import com.woodarddigital.soundbucket.core.designsystem.trackCount
import com.woodarddigital.soundbucket.core.model.AlbumDetail
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.network.CoverSize
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import com.woodarddigital.soundbucket.core.player.QueueContext
import com.woodarddigital.soundbucket.player.LocalPlayerUi

data class AlbumUiState(
    val load: DetailState<AlbumDetail> = DetailState.Loading,
    val refreshing: Boolean = false,
)

/** `Album · 2019 · 12 tracks[ · 2 discs][ · length]`; the length only for several discs or an hour and more. */
fun albumMeta(d: AlbumDetail): String {
    val parts = mutableListOf(albumTypeWord(d.type))
    d.year?.takeIf { it != 0 }?.let { parts += it.toString() }
    parts += trackCount(d.trackCount)
    if (d.discCount > 1) parts += "${d.discCount} discs"
    if (d.discCount > 1 || d.durationMs >= 3_600_000) parts += formatAlbumLength(d.durationMs)
    return parts.joinToString(" · ")
}

/** One entry of the track list: a "Disc N" subheader or a track with the number to show. */
sealed interface AlbumRow {
    data class Disc(val number: Int) : AlbumRow
    data class Track(val track: TrackSummary, val label: String) : AlbumRow
}

/** Tracks in order with "Disc N" subheaders when the album spans several discs. */
fun albumRows(d: AlbumDetail): List<AlbumRow> {
    val multi = d.discCount > 1 || d.tracks.map { it.disc }.distinct().size > 1
    val rows = mutableListOf<AlbumRow>()
    var lastDisc: Int? = null
    d.tracks.forEachIndexed { i, t ->
        if (multi && t.disc != lastDisc) {
            rows += AlbumRow.Disc(t.disc)
            lastDisc = t.disc
        }
        rows += AlbumRow.Track(t, (t.number ?: (i + 1)).toString())
    }
    return rows
}

@HiltViewModel
class AlbumViewModel @Inject constructor(
    private val repo: MusicRepository,
    handle: SavedStateHandle,
) : ViewModel() {
    private val id: String = checkNotNull(handle["id"])
    private val result = MutableStateFlow<RefreshResult?>(null)
    private val refreshing = MutableStateFlow(false)

    val state: StateFlow<AlbumUiState> = combine(repo.observeAlbum(id), result, refreshing) { detail, res, busy ->
        // An album row from a list has no tracks until its own page was fetched; that is not a cached album.
        val usable = detail?.takeIf { it.tracks.isNotEmpty() || it.trackCount == 0 || res is RefreshResult.Ok }
        AlbumUiState(detailState(usable, res, "album", "Couldn't load this album"), busy)
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), AlbumUiState())

    init {
        load(force = false)
    }

    private fun load(force: Boolean) {
        viewModelScope.launch {
            refreshing.value = force
            result.value = repo.refreshAlbum(id, force)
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
fun AlbumScreen(
    onBack: () -> Unit,
    onArtist: (String) -> Unit,
    onGenre: (String) -> Unit,
    viewModel: AlbumViewModel = hiltViewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val player = LocalPlayerUi.current
    val album = (state.load as? DetailState.Ready)?.data
    val context = album?.let { QueueContext("album", it.id, it.title) }
    AlbumContent(
        state, onBack, onArtist, onGenre,
        onPlay = { if (album != null && context != null) player.playTracks(album.tracks, context, open = true) },
        onRefresh = viewModel::refresh,
        onRetry = viewModel::retry,
        onPlayTrack = { t -> if (album != null && context != null) player.playTracks(album.tracks, context, startTrackId = t.id) },
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AlbumContent(
    state: AlbumUiState,
    onBack: () -> Unit,
    onArtist: (String) -> Unit,
    onGenre: (String) -> Unit,
    onPlay: () -> Unit,
    onRefresh: () -> Unit,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
    onPlayTrack: (TrackSummary) -> Unit = {},
) {
    val c = SbTheme.colors
    SbScreenScaffold(
        "Album", modifier, onBack = onBack,
        actions = {
            (state.load as? DetailState.Ready)?.data?.let {
                PinToHomeMoreButton(Pin.album(it.id), it.title, extra = com.woodarddigital.soundbucket.nfc.nfcTagEntries(com.woodarddigital.soundbucket.nfc.albumNfcTarget(it)))
            }
        },
        onRefresh = onRefresh, refreshing = state.refreshing,
    ) {
        when (val load = state.load) {
            is DetailState.Ready -> {
                val d = load.data
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
                    item(key = "notice") { MusicNoticeBanner(load.notice) }
                    item(key = "hero") {
                        MusicHero(d.title) { m -> SbCover(d.id, d.coverHash, d.title, CoverSize.Full, m) }
                    }
                    item(key = "body") {
                        androidx.compose.foundation.layout.Column(Modifier.padding(horizontal = 16.dp)) {
                            Text(
                                d.title,
                                color = c.text,
                                style = MaterialTheme.typography.headlineSmall,
                                fontWeight = if (SbTheme.theme == ThemeName.Classic) FontWeight.Normal else FontWeight.Bold,
                            )
                            Text(
                                d.albumArtist.name,
                                Modifier
                                    .heightIn(min = 44.dp)
                                    .clickable(role = Role.Button) { onArtist(d.albumArtist.id) }
                                    .padding(top = 12.dp),
                                color = if (SbTheme.theme == ThemeName.Classic) c.accentText else c.text2,
                                fontSize = 14.sp,
                            )
                            Text(albumMeta(d), color = c.muted, fontSize = 13.sp)
                            DownloadNote(DownloadKind.ALBUM, d.id, "album", d.canDownload)
                            if (d.genres.isNotEmpty()) {
                                FlowRow(
                                    Modifier.padding(top = 8.dp),
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    d.genres.forEach { g ->
                                        Box(
                                            Modifier
                                                .heightIn(min = 32.dp)
                                                .clip(RoundedCornerShape(16.dp))
                                                .background(c.chip)
                                                .clickable(role = Role.Button) { onGenre(g.id) }
                                                .padding(horizontal = 12.dp),
                                            contentAlignment = Alignment.Center,
                                        ) { Text(g.name, color = c.text2, fontSize = 12.sp, fontWeight = FontWeight.SemiBold) }
                                    }
                                }
                            }
                            Row(
                                Modifier.fillMaxWidth().padding(top = 14.dp),
                                horizontalArrangement = Arrangement.Start,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                DownloadButton(DownloadKind.ALBUM, d.id, d.canDownload, d.title)
                                AlbumActions(d)
                                // Keeps Play on the right whether or not the download button shows.
                                Spacer(Modifier.weight(1f))
                                MusicPlayButton("Play album", onPlay)
                            }
                        }
                    }
                    items(albumRows(d), key = { row ->
                        when (row) {
                            is AlbumRow.Disc -> "disc:${row.number}"
                            is AlbumRow.Track -> "t:${row.track.id}"
                        }
                    }) { row ->
                        when (row) {
                            is AlbumRow.Disc -> Text(
                                "Disc ${row.number}",
                                Modifier.padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 4.dp),
                                color = c.muted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Bold,
                            )
                            is AlbumRow.Track -> AlbumTrackRow(row) { onPlayTrack(row.track) }
                        }
                    }
                }
            }
            else -> MusicDetailStatus(
                load, onRetry, onBack,
                notFound = "Album not found",
                offlineBody = "This album isn't saved on this phone.",
            )
        }
    }
}

@Composable
private fun AlbumTrackRow(row: AlbumRow.Track, onClick: () -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(row.label, Modifier.width(28.dp), color = c.muted, fontSize = 13.sp, textAlign = TextAlign.End)
        Text(
            row.track.title,
            Modifier.weight(1f),
            color = c.text,
            fontSize = 14.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        Text(formatTrackTime(row.track.durationMs), color = c.muted, fontSize = 12.sp)
    }
}

/** Add the album to a playlist, and the album's More menu (like all, start radio, go to the artist). */
@Composable
private fun AlbumActions(album: com.woodarddigital.soundbucket.core.model.AlbumDetail) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    val nav = LocalMusicNav.current
    val player = LocalPlayerUi.current
    val offline = ui.collectOffline()
    val liked = ui.collectLiked()
    var adding by remember { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    val ids = album.tracks.map { it.id }
    val allLiked = ids.isNotEmpty() && ids.all { it in liked }
    Row {
        Box(
            Modifier.size(44.dp).clickable(role = Role.Button) { adding = true }.semantics { contentDescription = "Add album to playlist" },
            contentAlignment = Alignment.Center,
        ) { SbIconView(SbIcon.Playlist, c.muted, size = 22.dp) }
        Box(
            Modifier.size(44.dp).clickable(role = Role.Button) { menu = true }.semantics { contentDescription = "More options" },
            contentAlignment = Alignment.Center,
        ) { SbIconView(SbIcon.More, c.muted, size = 22.dp) }
    }
    if (adding) AddToPlaylistSheet(AddTarget.Album(album.id, album.title), onDismiss = { adding = false })
    if (menu) {
        MenuSheet(
            listOf(
                MenuEntry("Add to playlist", SbIcon.Playlist, closes = false, tag = "album_menu_add") { menu = false; adding = true },
                MenuEntry(
                    if (allLiked) "Remove all from Liked Songs" else "Like all", if (allLiked) SbIcon.HeartFilled else SbIcon.Heart,
                    enabled = ids.isNotEmpty(), tag = "album_menu_like",
                ) {
                    ui.write({ setLiked(ids, !allLiked) })
                    ui.say(if (allLiked) "Removed ${ids.size} from Liked Songs" else "Liked ${ids.size} songs")
                },
                MenuEntry(
                    "Start radio", SbIcon.Radio, enabled = !offline && ids.isNotEmpty(), hint = if (offline) RADIO_OFFLINE_HINT else null, tag = "album_menu_radio",
                ) { player.startRadio(com.woodarddigital.soundbucket.core.model.RadioSeed("album", album.id)) },
                MenuEntry("Go to artist", SbIcon.User, tag = "album_menu_artist") { nav.onArtist(album.albumArtist.id) },
            ),
            onDismiss = { menu = false },
        )
    }
}
