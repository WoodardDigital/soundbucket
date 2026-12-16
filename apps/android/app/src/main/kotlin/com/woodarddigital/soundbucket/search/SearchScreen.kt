package com.woodarddigital.soundbucket.search

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.core.designsystem.CoverRef
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbSectionHeader
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.SbTile
import com.woodarddigital.soundbucket.core.designsystem.formatPercent
import com.woodarddigital.soundbucket.core.designsystem.formatTrackTime
import com.woodarddigital.soundbucket.core.designsystem.gridColumns
import com.woodarddigital.soundbucket.core.designsystem.rememberSbWidthClass
import com.woodarddigital.soundbucket.core.designsystem.songCount
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.sermons.SermonRow
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.podcasts.NoticeHost
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.player.QueueContext
import com.woodarddigital.soundbucket.player.LocalPlayerUi
import com.woodarddigital.soundbucket.podcasts.relativeDay
import com.woodarddigital.soundbucket.podcasts.rememberNotice

/** Strings of the search screen, shared with the tests. */
object SearchText {
    const val Placeholder = "Search title or author"
    const val Hint = "Search your books by title, author or series."
    const val Searching = "Searching…"
    const val Unreachable = "Can't reach the server."
    const val Failed = "Couldn't search."
    fun none(term: String) = "No books match \"$term\"."
    fun results(total: Int) = "$total ${if (total == 1) "result" else "results"}"
}

/** Search, wired to its ViewModel. Navigation targets are parameters. */
@Composable
fun SearchScreen(
    onBack: () -> Unit,
    onBook: (String) -> Unit,
    onShow: (String) -> Unit,
    onAlbum: (String) -> Unit,
    onArtist: (String) -> Unit,
    onPlaylist: (String) -> Unit,
    onRequestAlbum: (String) -> Unit,
    onSermon: (String) -> Unit,
    vm: SearchViewModel = hiltViewModel(),
) {
    val state by vm.state.collectAsStateWithLifecycle()
    SearchContent(
        state = state,
        onBack = onBack,
        onInput = vm::onInput,
        onSubmit = vm::submit,
        onBook = onBook,
        onShow = onShow,
        onAlbum = onAlbum,
        onArtist = onArtist,
        onPlaylist = onPlaylist,
        onRequestAlbum = onRequestAlbum,
        onSermon = onSermon,
        autofocus = vm.startedEmpty,
    )
}

/**
 * Stateless search screen: a top bar with the field, then the hint, a status line or the result sections. Tapping an
 * episode or a song plays it; multi-select and genres are not part of A1.
 */
@Composable
fun SearchContent(
    state: SearchUiState,
    onBack: () -> Unit,
    onInput: (String) -> Unit,
    onSubmit: () -> Unit,
    onBook: (String) -> Unit,
    onShow: (String) -> Unit,
    onAlbum: (String) -> Unit,
    onArtist: (String) -> Unit,
    onPlaylist: (String) -> Unit,
    onRequestAlbum: (String) -> Unit,
    modifier: Modifier = Modifier,
    autofocus: Boolean = false,
    onSermon: (String) -> Unit = {},
    now: Long = System.currentTimeMillis(),
) {
    val c = SbTheme.colors
    val notice = rememberNotice()
    val player = LocalPlayerUi.current
    Column(
        modifier
            .fillMaxSize()
            .background(c.bg)
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)),
    ) {
        SearchBar(state, onBack, onInput, onSubmit, autofocus)
        Box(Modifier.weight(1f).fillMaxWidth().windowInsetsPadding(WindowInsets.navigationBars)) {
            LazyColumn(Modifier.fillMaxSize().testTag("search_list"), contentPadding = androidx.compose.foundation.layout.PaddingValues(bottom = 24.dp)) {
                when (val body = state.body) {
                    SearchBody.Hint -> item("hint") { Hint(SearchText.Hint) }
                    SearchBody.Searching -> item("searching") { Hint(SearchText.Searching) }
                    is SearchBody.None -> item("none") { Hint(SearchText.none(body.term)) }
                    is SearchBody.Error -> item("error") { SbErrorBanner(body.message, Modifier.padding(16.dp)) }
                    is SearchBody.Results -> results(body, onBook, onShow, onAlbum, onArtist, onPlaylist, now, onEpisode = { player.playEpisode(it) }, onSermon = onSermon) { songs, id ->
                        player.playTracks(songs, QueueContext("search", null, "Search"), startTrackId = id)
                    }
                }
                if (state.canRequest) item("request") { RequestRow { onRequestAlbum(state.term) } }
            }
            NoticeHost(notice)
        }
    }
}

@Composable
private fun SearchBar(state: SearchUiState, onBack: () -> Unit, onInput: (String) -> Unit, onSubmit: () -> Unit, autofocus: Boolean) {
    val c = SbTheme.colors
    val focus = remember { FocusRequester() }
    if (autofocus) LaunchedEffect(Unit) { runCatching { focus.requestFocus() } }
    Row(
        Modifier
            .fillMaxWidth()
            .background(c.topbarBg)
            .windowInsetsPadding(WindowInsets.statusBars)
            .heightIn(min = 56.dp)
            .padding(start = 4.dp, end = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Box(
            Modifier.size(48.dp).clickable(role = Role.Button, onClick = onBack).semantics { contentDescription = "Back" },
            contentAlignment = Alignment.Center,
        ) { SbIconView(SbIcon.Back, c.topbarText) }
        Row(
            Modifier.weight(1f).height(48.dp).background(c.chip, RoundedCornerShape(24.dp)).padding(horizontal = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            SbIconView(SbIcon.Search, c.muted, size = 18.dp)
            BasicTextField(
                value = state.input,
                onValueChange = onInput,
                singleLine = true,
                textStyle = TextStyle(color = c.text, fontSize = 16.sp),
                cursorBrush = SolidColor(c.accent),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search, autoCorrectEnabled = false),
                keyboardActions = KeyboardActions(onSearch = { onSubmit() }),
                modifier = Modifier
                    .weight(1f)
                    .focusRequester(focus)
                    .testTag("search_field")
                    .semantics { contentDescription = state.fieldLabel },
                decorationBox = { inner ->
                    Box(contentAlignment = Alignment.CenterStart) {
                        if (state.input.isEmpty()) Text(SearchText.Placeholder, color = c.dim, fontSize = 16.sp)
                        inner()
                    }
                },
            )
        }
    }
}

@Composable
private fun Hint(text: String) {
    Text(
        text,
        color = SbTheme.colors.muted,
        fontSize = 14.sp,
        textAlign = TextAlign.Center,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 32.dp),
    )
}

private fun LazyListScope.results(
    body: SearchBody.Results,
    onBook: (String) -> Unit,
    onShow: (String) -> Unit,
    onAlbum: (String) -> Unit,
    onArtist: (String) -> Unit,
    onPlaylist: (String) -> Unit,
    now: Long,
    onEpisode: (String) -> Unit,
    onSermon: (String) -> Unit,
    onSong: (List<TrackSummary>, String) -> Unit,
) {
    if (body.books.isNotEmpty()) {
        if (body.showBooksHeader) item("h_books") { SbSectionHeader("Books", Modifier.padding(top = 8.dp)) }
        item("books_count") { Sub(SearchText.results(body.booksTotal), heading = false, topPad = 12) }
        items(body.books, key = { "book_${it.id}" }) { SearchBookRow(it, onClick = { onBook(it.id) }) }
    }
    if (body.sermons.isNotEmpty()) {
        item("h_sermons") { SbSectionHeader("Sermons", Modifier.padding(top = 8.dp)) }
        items(body.sermons, key = { "sermon_${it.id}" }) { SermonRow(it, onClick = { onSermon(it.id) }) }
    }
    if (body.podcastCount > 0) {
        item("h_podcasts") { SbSectionHeader("Podcasts", Modifier.padding(top = 8.dp)) }
        if (body.shows.isNotEmpty()) {
            item("sub_shows") { Sub("Shows") }
            items(body.shows, key = { "show_${it.id}" }) {
                ResultRow(it.title, "Podcast" + (it.author?.takeIf { a -> a.isNotEmpty() }?.let { a -> " · $a" } ?: "")) { onShow(it.id) }
            }
        }
        if (body.episodes.isNotEmpty()) {
            item("sub_episodes") { Sub("Episodes") }
            items(body.episodes, key = { "ep_${it.id}" }) {
                ResultRow(it.title, "${it.podcastTitle} · ${relativeDay(it.pubDate, now)}") { onEpisode(it.id) }
            }
        }
    }
    if (body.musicCount > 0) {
        item("h_music") { SbSectionHeader("Music", Modifier.padding(top = 8.dp)) }
        if (body.albums.isNotEmpty()) {
            item("sub_albums") { Sub("Albums") }
            item("albums") { AlbumGrid(body.albums, onAlbum) }
        }
        if (body.artists.isNotEmpty()) {
            item("sub_artists") { Sub("Artists") }
            items(body.artists, key = { "artist_${it.id}" }) { ResultRow(it.name, "Artist · ${songCount(it.trackCount)}") { onArtist(it.id) } }
        }
        if (body.songs.isNotEmpty()) {
            item("sub_songs") { Sub("Songs") }
            items(body.songs, key = { "song_${it.id}" }) {
                ResultRow(it.title, "${it.artists.joinToString(", ") { a -> a.name }} · ${it.albumTitle} · ${formatTrackTime(it.durationMs)}") { onSong(body.songs, it.id) }
            }
        }
        if (body.playlists.isNotEmpty()) {
            item("sub_playlists") { Sub("Playlists") }
            items(body.playlists, key = { "playlist_${it.id}" }) { ResultRow(it.name, "Playlist · ${songCount(it.trackCount)}") { onPlaylist(it.id) } }
        }
    }
}

/** A small heading inside a section ("Shows", "Albums"), or the result count when [heading] is false. */
@Composable
private fun Sub(text: String, heading: Boolean = true, topPad: Int = 14) {
    Text(
        text,
        color = SbTheme.colors.muted,
        fontSize = 12.sp,
        fontWeight = if (heading) FontWeight.SemiBold else FontWeight.Normal,
        modifier = Modifier.padding(start = SbDimens.screenPadding, end = SbDimens.screenPadding, top = topPad.dp, bottom = 6.dp),
    )
}

@Composable
private fun ResultRow(title: String, subtitle: String, onClick: () -> Unit) {
    val c = SbTheme.colors
    Column(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = SbDimens.screenPadding, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
    ) {
        Text(title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(subtitle, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** Albums in rows of 2, 3 or 4 tiles by window width (up to 6 albums, so at most three rows). */
@Composable
private fun AlbumGrid(albums: List<AlbumSummary>, onAlbum: (String) -> Unit) {
    val columns = gridColumns(rememberSbWidthClass())
    Column(Modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        albums.chunked(columns).forEach { row ->
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                row.forEach { a ->
                    SbTile(a.title, CoverRef(a.id, a.coverHash), Modifier.weight(1f), subtitle = a.albumArtist.name, onClick = { onAlbum(a.id) })
                }
                repeat(columns - row.size) { Spacer(Modifier.weight(1f)) }
            }
        }
    }
}

/** A book result: cover with a progress line, title, authors and how far along the reader is. */
@Composable
fun SearchBookRow(item: ItemSummary, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    val p = item.progress
    val finished = p?.isFinished == true
    val pct = when {
        p == null || p.durationMs <= 0 -> 0
        finished -> 100
        else -> formatPercent(p.positionMs, p.durationMs)
    }
    val status = when {
        finished -> "Finished"
        pct > 0 -> "$pct% listened"
        else -> "Not started"
    }
    Row(
        modifier.fillMaxWidth().heightIn(min = 60.dp).clickable(role = Role.Button, onClick = onClick).padding(horizontal = SbDimens.screenPadding, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.size(56.dp)) {
            SbCover(item.id, item.coverHash, item.title, CoverSize.Thumb, Modifier.size(56.dp), RoundedCornerShape(6.dp))
            if (pct > 0 && !finished) SbProgressBar(pct / 100f, Modifier.align(Alignment.BottomCenter))
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(item.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(item.authors.joinToString(", ") { it.name }, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(status, color = c.muted, fontSize = 12.sp, maxLines = 1)
        }
    }
}

/** "Can't find it? Request an album": opens the request search with the term. */
@Composable
private fun RequestRow(onClick: () -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier
            .padding(start = 16.dp, end = 16.dp, top = 20.dp)
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .background(c.surface2, RoundedCornerShape(8.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 6.dp)
            .testTag("request_row"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text("Can't find it?", color = c.muted, fontSize = 12.sp)
            Text("Request an album", color = c.text, fontSize = 14.sp, fontWeight = FontWeight.Bold)
        }
        SbIconView(SbIcon.Chevron, c.muted, size = 18.dp)
    }
}
