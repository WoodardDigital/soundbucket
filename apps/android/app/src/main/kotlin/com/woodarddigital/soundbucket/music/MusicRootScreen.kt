package com.woodarddigital.soundbucket.music

import com.woodarddigital.soundbucket.requests.RequestsBadge
import com.woodarddigital.soundbucket.requests.RequestsBadgeViewModel
import com.woodarddigital.soundbucket.requests.requestsReadyText
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridScope
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.core.database.dao.AlbumSort
import com.woodarddigital.soundbucket.core.database.dao.TrackSort
import com.woodarddigital.soundbucket.core.designsystem.CoverRef
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSegmentedTabs
import com.woodarddigital.soundbucket.core.designsystem.SbShelf
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.SbTile
import com.woodarddigital.soundbucket.core.designsystem.SbTopBarAction
import com.woodarddigital.soundbucket.core.designsystem.albumCount
import com.woodarddigital.soundbucket.core.designsystem.formatAlbumLength
import com.woodarddigital.soundbucket.core.designsystem.gridColumns
import com.woodarddigital.soundbucket.core.designsystem.rememberSbWidthClass
import com.woodarddigital.soundbucket.core.designsystem.songCount
import com.woodarddigital.soundbucket.core.data.WriteResult
import com.woodarddigital.soundbucket.core.model.ContextTile
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.MusicHomeRow
import com.woodarddigital.soundbucket.core.model.PlaylistSummary
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.player.QueueContext
import com.woodarddigital.soundbucket.player.LocalPlayerUi

/** Everything the Music root can do. Navigation and "later phase" taps are callbacks so tests need no Hilt. */
data class MusicRootActions(
    val onTab: (MusicTab) -> Unit = {},
    val onLibrary: (String?) -> Unit = {},
    val onAlbumSort: (AlbumSort) -> Unit = {},
    val onSongSort: (TrackSort) -> Unit = {},
    val onRefresh: () -> Unit = {},
    val onRetry: () -> Unit = {},
    val onLoadMore: () -> Unit = {},
    val onAlbum: (String) -> Unit = {},
    val onArtist: (String) -> Unit = {},
    val onGenre: (String) -> Unit = {},
    val onPlaylist: (String) -> Unit = {},
    val onLiked: () -> Unit = {},
    val onSearch: () -> Unit = {},
    /** My requests (album requests), shown when [MusicRootContent]'s `requests` is set. */
    val onRequests: () -> Unit = {},
    /** Plays [tracks] as a queue from [QueueContext], starting at the track with the given id (or the first). */
    val onPlayTracks: (List<TrackSummary>, String?, QueueContext) -> Unit = { _, _, _ -> },
)

@Composable
fun MusicRootScreen(
    onAlbum: (String) -> Unit,
    onArtist: (String) -> Unit,
    onGenre: (String) -> Unit,
    onPlaylist: (String) -> Unit,
    onLiked: () -> Unit,
    onSearch: () -> Unit,
    onRequests: () -> Unit = {},
    viewModel: MusicRootViewModel = hiltViewModel(),
    requestsVm: RequestsBadgeViewModel = hiltViewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val requests by requestsVm.badge.collectAsStateWithLifecycle()
    androidx.lifecycle.compose.LifecycleResumeEffect(requestsVm) { requestsVm.refresh(); onPauseOrDispose {} }
    val player = LocalPlayerUi.current
    Box(Modifier.fillMaxSize()) {
        MusicRootContent(
            state,
            MusicRootActions(
                onTab = viewModel::onTab,
                onLibrary = viewModel::onLibrary,
                onAlbumSort = viewModel::onAlbumSort,
                onSongSort = viewModel::onSongSort,
                onRefresh = viewModel::refresh,
                onRetry = viewModel::retry,
                onLoadMore = viewModel::loadMore,
                onAlbum = onAlbum,
                onArtist = onArtist,
                onGenre = onGenre,
                onPlaylist = onPlaylist,
                onLiked = onLiked,
                onSearch = onSearch,
                onRequests = onRequests,
                onPlayTracks = { tracks, start, ctx -> player.playTracks(tracks, ctx, startTrackId = start, open = start == null) },
            ),
            requests = requests,
        )
    }
}

@Composable
fun MusicRootContent(
    state: MusicRootUiState,
    actions: MusicRootActions,
    modifier: Modifier = Modifier,
    /** Non-null when this person may request albums: the top bar shows Requests with the ready count (the web's link). */
    requests: RequestsBadge? = null,
) {
    SbScreenScaffold(
        title = "Music",
        modifier = modifier,
        actions = {
            if (state.showLibrarySwitcher) LibrarySwitcher(state.libraries, state.libraryId, actions.onLibrary)
            if (requests != null) RequestsLink(requests.ready, actions.onRequests)
            SbTopBarAction(SbIcon.Search, "Search", actions.onSearch)
        },
        onRefresh = actions.onRefresh,
        refreshing = state.refreshing,
    ) {
        Column(Modifier.fillMaxSize()) {
            SbSegmentedTabs(
                options = MusicTab.entries.map { it.label },
                selectedIndex = state.tab.ordinal,
                onSelect = { actions.onTab(MusicTab.entries[it]) },
                modifier = Modifier.padding(horizontal = SbDimens.screenPadding, vertical = 8.dp).testTag(MusicTags.Tabs),
                scrollable = true,
            )
            Box(Modifier.weight(1f).fillMaxWidth()) {
                when {
                    state.loading -> SbLoading(Modifier.fillMaxSize())
                    state.sectionEmpty && state.notice != null -> Scrollable {
                        SbErrorState(emptyErrorMessage(state), actions.onRetry)
                    }
                    // The Playlists tab keeps its header (and the New playlist button) when there are none.
                    state.sectionEmpty && state.tab != MusicTab.PLAYLISTS -> Scrollable { SbEmptyState(emptyText(state.tab)) }
                    else -> Column(Modifier.fillMaxSize()) {
                        MusicNoticeBanner(state.notice)
                        when (state.tab) {
                            MusicTab.OVERVIEW -> OverviewTab(state, actions)
                            MusicTab.PLAYLISTS -> PlaylistsTab(state, actions)
                            MusicTab.ARTISTS -> ArtistsTab(state, actions)
                            MusicTab.GENRES -> GenresTab(state, actions)
                            MusicTab.SONGS -> SongsTab(state, actions)
                        }
                    }
                }
            }
        }
    }
}

/** What an empty tab with a failed load says: the offline wording, or "Couldn't load <what>.". */
internal fun emptyErrorMessage(state: MusicRootUiState): String = when (val n = state.notice) {
    Notice.Offline -> "Can't reach the server."
    is Notice.Failed -> if (state.tab == MusicTab.GENRES) "Couldn't load genres." else n.message
    null -> ""
}

internal fun emptyText(tab: MusicTab): String = when (tab) {
    MusicTab.OVERVIEW -> "No albums yet. Add a music library to get started."
    MusicTab.PLAYLISTS -> "No playlists yet."
    MusicTab.ARTISTS -> "No artists yet."
    MusicTab.GENRES -> "No genres yet. They come from the genre tags in your music files."
    MusicTab.SONGS -> "No songs yet."
}

@Composable
private fun Scrollable(content: @Composable () -> Unit) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) { content() }
}

@Composable
private fun LibrarySwitcher(libraries: List<MeLibrary>, selectedId: String?, onSelect: (String?) -> Unit) {
    val c = SbTheme.colors
    var open by remember { mutableStateOf(false) }
    val label = libraries.firstOrNull { it.id == selectedId }?.name ?: "All libraries"
    Box {
        Row(
            Modifier
                .heightIn(min = 48.dp)
                .clickable(role = Role.Button) { open = true }
                .semantics { contentDescription = "Library: $label" }
                .padding(horizontal = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(label, color = c.topbarText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 120.dp))
            SbIconView(SbIcon.Down, c.topbarText, size = 18.dp)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, containerColor = c.surface2) {
            (listOf<Pair<String?, String>>(null to "All libraries") + libraries.map { it.id to it.name }).forEach { (id, name) ->
                DropdownMenuItem(
                    text = { Text(name, color = if (id == selectedId) c.accentText else c.text) },
                    onClick = {
                        open = false
                        onSelect(id)
                    },
                )
            }
        }
    }
}

// --- Overview ---

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun OverviewTab(state: MusicRootUiState, a: MusicRootActions) {
    val columns = gridColumns(rememberSbWidthClass())
    val grid = rememberLazyGridState()
    LoadMoreEffect(grid, enabled = state.albumsHasMore, onLoadMore = a.onLoadMore)
    LazyVerticalGrid(
        columns = GridCells.Fixed(columns),
        state = grid,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = SbDimens.screenPadding, end = SbDimens.screenPadding, bottom = 24.dp),
        horizontalArrangement = Arrangement.spacedBy(SbDimens.gap),
        verticalArrangement = Arrangement.spacedBy(SbDimens.gap),
    ) {
        state.homeRows.forEach { row -> homeRow(row, a) }

        playlistsSection(state.playlists, a)

        full(key = "albums-header") {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 44.dp).padding(top = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                GridHeader("Albums", Modifier.weight(1f))
                MusicSelect(
                    label = "Sort albums",
                    options = AlbumSort.entries.map { it to it.label() },
                    selected = state.albumSort,
                    onSelect = a.onAlbumSort,
                )
            }
        }
        if (state.albums.isEmpty()) {
            full(key = "albums-empty") { MutedLine(emptyText(MusicTab.OVERVIEW)) }
        } else {
            items(state.albums, key = { "a:${it.id}" }) { album -> MusicAlbumCard(album, onClick = { a.onAlbum(album.id) }) }
        }
        if (state.loadingMore) full(key = "albums-more") { SbLoading(Modifier.heightIn(min = 56.dp)) }
    }
}

/** The playlist header (with New playlist) and the cards, smart, Liked and regular alike: the Overview section and the Playlists tab. */
private fun LazyGridScope.playlistsSection(playlists: List<PlaylistSummary>, a: MusicRootActions) {
    full(key = "playlists-header") { PlaylistsHeader(a.onPlaylist) }
    if (playlists.isEmpty()) {
        full(key = "playlists-empty") { MutedLine("No playlists yet.") }
    } else {
        items(playlists, key = { "p:${it.id}" }) { p ->
            PlaylistCard(p) { if (p.kind == "liked") a.onLiked() else a.onPlaylist(p.id) }
        }
    }
}

@Composable
private fun PlaylistsTab(state: MusicRootUiState, a: MusicRootActions) {
    LazyVerticalGrid(
        columns = GridCells.Fixed(gridColumns(rememberSbWidthClass())),
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = SbDimens.screenPadding, end = SbDimens.screenPadding, bottom = 24.dp),
        horizontalArrangement = Arrangement.spacedBy(SbDimens.gap),
        verticalArrangement = Arrangement.spacedBy(SbDimens.gap),
    ) { playlistsSection(state.playlists, a) }
}

internal fun LazyGridScope.full(key: Any, content: @Composable () -> Unit) {
    item(key = key, span = { GridItemSpan(maxLineSpan) }) { content() }
}

private fun LazyGridScope.homeRow(row: MusicHomeRow, a: MusicRootActions) {
    val playAll = (row as? MusicHomeRow.TopMonth)?.playAll == true || (row as? MusicHomeRow.Rediscover)?.playAll == true
    val shelfTracks = when (row) {
        is MusicHomeRow.TopMonth -> row.items
        is MusicHomeRow.Rediscover -> row.items
        else -> emptyList()
    }
    val shelfContext = QueueContext("tracks", row.id, row.title)
    item(key = "h:${row.id}", span = { GridItemSpan(maxLineSpan) }) {
        Column {
            ShelfHeader(row.title, if (playAll) "Play all" else null) { a.onPlayTracks(shelfTracks, null, shelfContext) }
            SbShelf(contentPadding = PaddingValues(0.dp)) {
                when (row) {
                    is MusicHomeRow.Recent -> items(row.items, key = { "${it.kind}:${it.id}" }) { t ->
                        RecentTile(t) {
                            when (t.kind) {
                                "album" -> a.onAlbum(t.id)
                                "liked" -> a.onLiked()
                                else -> a.onPlaylist(t.id)
                            }
                        }
                    }
                    is MusicHomeRow.JumpBack -> items(row.items, key = { it.id }) { album ->
                        MusicAlbumCard(album, { a.onAlbum(album.id) }, Modifier.width140())
                    }
                    is MusicHomeRow.Added -> items(row.items, key = { it.id }) { album ->
                        MusicAlbumCard(album, { a.onAlbum(album.id) }, Modifier.width140())
                    }
                    is MusicHomeRow.TopMonth -> items(row.items, key = { it.id }) { t ->
                        SbTile(t.title, CoverRef(t.albumId, t.coverHash), Modifier.width140(), trackArtists(t), onClick = { a.onPlayTracks(shelfTracks, t.id, shelfContext) })
                    }
                    is MusicHomeRow.Rediscover -> items(row.items, key = { it.id }) { t ->
                        SbTile(t.title, CoverRef(t.albumId, t.coverHash), Modifier.width140(), trackArtists(t), onClick = { a.onPlayTracks(shelfTracks, t.id, shelfContext) })
                    }
                }
            }
        }
    }
}

private fun Modifier.width140(): Modifier = this.width(SbDimens.shelfTileWidth)

@Composable
private fun ShelfHeader(title: String, action: String?, onAction: () -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().heightIn(min = 44.dp).padding(top = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(title, color = c.text, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f, fill = false))
        if (action != null) {
            Box(Modifier.heightIn(min = 44.dp).clickable(role = Role.Button, onClick = onAction), contentAlignment = Alignment.Center) {
                Text(action, color = c.accentText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(start = 12.dp))
            }
        }
    }
}

@Composable
internal fun GridHeader(title: String, modifier: Modifier = Modifier) {
    Text(
        title,
        modifier.padding(vertical = 8.dp),
        color = SbTheme.colors.text,
        style = MaterialTheme.typography.titleMedium,
    )
}

@Composable
internal fun MutedLine(text: String) {
    Text(text, Modifier.fillMaxWidth().padding(vertical = 12.dp), color = SbTheme.colors.muted, style = MaterialTheme.typography.bodyMedium)
}

@Composable
private fun RecentTile(t: ContextTile, onClick: () -> Unit) {
    MusicTile(
        title = t.title,
        subtitle = when (t.kind) {
            "album" -> "Album"
            "smart" -> "Smart playlist"
            else -> "Playlist"
        },
        modifier = Modifier.width140(),
        onClick = onClick,
    ) {
        if (t.kind == "album") {
            SbCover(t.id, t.coverHash, t.title, CoverSize.Thumb, Modifier.fillMaxWidth())
        } else {
            MusicPlaylistArt(t.title, t.coverAlbumId, t.coverHash, Modifier.fillMaxWidth(), liked = t.kind == "liked")
        }
    }
}

/** `Smart · 12 songs · 47 min`, or `N songs` for Liked Songs. */
internal fun playlistSub(p: PlaylistSummary): String = when (p.kind) {
    "liked" -> songCount(p.trackCount)
    DOWNLOADED_PLAYLIST_ID -> "${songCount(p.trackCount)} · On this phone"
    else -> buildString {
        if (p.kind == "smart") append("Smart · ")
        append(songCount(p.trackCount))
        append(" · ")
        append(formatAlbumLength(p.durationMs))
    }
}

@Composable
private fun PlaylistCard(p: PlaylistSummary, onClick: () -> Unit) {
    MusicTile(title = if (p.kind == "liked") "Liked Songs" else p.name, subtitle = playlistSub(p), onClick = onClick) {
        MusicPlaylistArt(p.name, p.coverAlbumId, p.coverHash, Modifier.fillMaxWidth(), liked = p.kind == "liked")
    }
}

/** A tile like [SbTile] with a custom art slot (playlist covers and the Liked heart). */
@Composable
internal fun MusicTile(
    title: String,
    subtitle: String?,
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
    art: @Composable () -> Unit,
) {
    val c = SbTheme.colors
    val click = if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier
    Column(modifier.then(click), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        art()
        Text(title, color = c.text, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (subtitle != null) Text(subtitle, color = c.muted, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

// --- Artists ---

@Composable
private fun ArtistsTab(state: MusicRootUiState, a: MusicRootActions) {
    val c = SbTheme.colors
    val list = rememberLazyListState()
    LoadMoreEffect(list, enabled = state.artistsHasMore, onLoadMore = a.onLoadMore)
    LazyColumn(Modifier.fillMaxSize(), list, contentPadding = PaddingValues(bottom = 24.dp)) {
        items(state.artists, key = { it.id }) { artist ->
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable(role = Role.Button) { a.onArtist(artist.id) }
                    .heightIn(min = 64.dp)
                    .padding(horizontal = SbDimens.screenPadding, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                ArtistAvatar(artist.name, artist.avatarCover(), 56.dp, CoverSize.Thumb)
                Column(Modifier.weight(1f)) {
                    Text(artist.name, color = c.text, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        "${albumCount(artist.albumCount)} · ${songCount(artist.trackCount)}",
                        color = c.muted,
                        style = MaterialTheme.typography.bodySmall,
                        maxLines = 1,
                    )
                }
                SbIconView(SbIcon.Chevron, c.dim, size = 18.dp)
            }
        }
        if (state.loadingMore) item { SbLoading(Modifier.heightIn(min = 56.dp)) }
    }
}

// --- Genres ---

@Composable
private fun GenresTab(state: MusicRootUiState, a: MusicRootActions) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(SbTheme.shape.cardRadiusDp.coerceAtLeast(2).dp)
    LazyVerticalGrid(
        columns = GridCells.Fixed(maxOf(2, gridColumns(rememberSbWidthClass()))),
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = SbDimens.screenPadding, end = SbDimens.screenPadding, top = 8.dp, bottom = 24.dp),
        horizontalArrangement = Arrangement.spacedBy(SbDimens.gap),
        verticalArrangement = Arrangement.spacedBy(SbDimens.gap),
    ) {
        items(state.genres, key = { it.id }) { g ->
            Column(
                Modifier
                    .fillMaxWidth()
                    .background(c.surface, shape)
                    .border(1.dp, c.border, shape)
                    .clickable(role = Role.Button) { a.onGenre(g.id) }
                    .heightIn(min = 76.dp)
                    .padding(14.dp),
                verticalArrangement = Arrangement.Center,
            ) {
                Text(g.name, color = c.text, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text("${albumCount(g.albumCount)} · ${songCount(g.trackCount)}", color = c.muted, style = MaterialTheme.typography.bodySmall, maxLines = 1)
            }
        }
    }
}

// --- Songs ---

@Composable
private fun SongsTab(state: MusicRootUiState, a: MusicRootActions) {
    val list = rememberLazyListState()
    LoadMoreEffect(list, enabled = state.songsHasMore, onLoadMore = a.onLoadMore)
    LazyColumn(Modifier.fillMaxSize(), list, contentPadding = PaddingValues(bottom = 24.dp)) {
        item(key = "sort") {
            Row(Modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding, vertical = 4.dp), horizontalArrangement = Arrangement.End) {
                MusicSelect(
                    label = "Sort songs",
                    options = TrackSort.entries.map { it to it.label() },
                    selected = state.songSort,
                    onSelect = a.onSongSort,
                )
            }
        }
        items(state.songs, key = { it.id }) { t ->
            MusicTrackRow(t, liked = t.id in state.likedIds, onClick = { a.onPlayTracks(state.songs, t.id, QueueContext("tracks", null, "Songs")) })
        }
        if (state.loadingMore) item { SbLoading(Modifier.heightIn(min = 56.dp)) }
    }
}

/** "Playlists" with a plus button: a new playlist or a new smart playlist. They are made on the phone and sync later. */
@Composable
private fun PlaylistsHeader(onOpen: (String) -> Unit) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    var menu by remember { mutableStateOf(false) }
    var naming by remember { mutableStateOf(false) }
    var smart by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().heightIn(min = 44.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
        GridHeader("Playlists", Modifier.weight(1f))
        Box(
            Modifier.size(44.dp).clickable(role = Role.Button) { menu = true }.semantics { contentDescription = "New playlist" }.testTag("playlists_plus"),
            contentAlignment = Alignment.Center,
        ) { SbIconView(SbIcon.Plus, c.text2, size = 22.dp) }
    }
    if (menu) {
        MenuSheet(
            listOf(
                MenuEntry("New playlist", SbIcon.Playlist, tag = "new_playlist") { naming = true },
                MenuEntry("New smart playlist", SbIcon.Settings, tag = "new_smart") { smart = true },
            ),
            onDismiss = { menu = false },
        )
    }
    if (naming) {
        PlaylistNameDialog("New playlist", "", "Create", onDismiss = { naming = false }) { name, onError ->
            ui.write({ createPlaylist(name) }) { r ->
                when (r) {
                    is WriteResult.Rejected -> onError(r.message)
                    is WriteResult.Ok -> { naming = false; ui.say("Created ${name.trim()}"); r.id?.let(onOpen) }
                }
            }
        }
    }
    if (smart) SmartPlaylistSheet(null, onDismiss = { smart = false }, onSaved = { id -> id?.let(onOpen) })
}

/** "Requests" in the Music top bar, with an accent count of requests that became ready (the web's `reqlink`). */
@Composable
private fun RequestsLink(ready: Int, onClick: () -> Unit) {
    val c = SbTheme.colors
    val label = if (ready > 0) "Requests, ${requestsReadyText(ready)}" else "Requests"
    Row(
        Modifier
            .heightIn(min = 48.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) { contentDescription = label }
            .padding(horizontal = 8.dp)
            .testTag(MusicTags.Requests),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text("Requests", color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
        if (ready > 0) {
            Box(Modifier.heightIn(min = 20.dp).background(c.accent, RoundedCornerShape(10.dp)).padding(horizontal = 7.dp), contentAlignment = Alignment.Center) {
                Text("$ready", color = c.onAccent, fontSize = 12.sp, fontWeight = FontWeight.Bold)
            }
        }
    }
}
