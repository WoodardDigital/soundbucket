package com.woodarddigital.soundbucket.music

import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.home.PinToHomeMoreButton
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.albumCount
import com.woodarddigital.soundbucket.core.designsystem.gridColumns
import com.woodarddigital.soundbucket.core.designsystem.rememberSbWidthClass
import com.woodarddigital.soundbucket.core.designsystem.songCount
import com.woodarddigital.soundbucket.core.model.GenreDetail
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.player.QueueContext
import com.woodarddigital.soundbucket.player.LocalPlayerUi

data class GenreUiState(
    val load: DetailState<GenreDetail> = DetailState.Loading,
    val hasMore: Boolean = false,
    val loadingMore: Boolean = false,
    val refreshing: Boolean = false,
    val likedIds: Set<String> = emptySet(),
)

@HiltViewModel
class GenreViewModel @Inject constructor(
    private val repo: MusicRepository,
    handle: SavedStateHandle,
) : ViewModel() {
    private val id: String = checkNotNull(handle["id"])
    private val result = MutableStateFlow<RefreshResult?>(null)
    private val refreshing = MutableStateFlow(false)
    private val loadingMore = MutableStateFlow(false)

    val state: StateFlow<GenreUiState> = combine(
        combine(repo.observeGenre(id), repo.observeGenrePaging(id), repo.observeLikedIds()) { g, p, l -> Triple(g, p, l) },
        result, refreshing, loadingMore,
    ) { (detail, page, liked), res, busy, more ->
        // The genre row from the Genres list has no albums or songs until its own page was fetched.
        val usable = detail?.takeIf {
            it.tracks.isNotEmpty() || it.albums.isNotEmpty() || res is RefreshResult.Ok ||
                (it.genre.albumCount == 0 && it.genre.trackCount == 0)
        }
        GenreUiState(detailState(usable, res, "genre", "Couldn't load this genre"), page.hasMore, more, busy, liked)
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), GenreUiState())

    init {
        load(force = false)
    }

    private fun load(force: Boolean) {
        viewModelScope.launch {
            refreshing.value = force
            result.value = repo.refreshGenre(id, force)
            refreshing.value = false
        }
    }

    fun refresh() = load(force = true)

    fun retry() {
        result.value = null
        load(force = true)
    }

    /** Next page of songs; ignored while one is loading or when all are loaded. */
    fun loadMore() {
        if (loadingMore.value) return
        loadingMore.value = true
        viewModelScope.launch {
            try {
                if (repo.observeGenrePaging(id).first().hasMore) {
                    val r = repo.loadMoreGenreTracks(id)
                    if (r !is RefreshResult.Ok) result.value = r
                }
            } finally {
                loadingMore.value = false
            }
        }
    }
}

@Composable
fun GenreScreen(
    onBack: () -> Unit,
    onAlbum: (String) -> Unit,
    viewModel: GenreViewModel = hiltViewModel(),
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val player = LocalPlayerUi.current
    val genre = (state.load as? DetailState.Ready)?.data
    Box(Modifier.fillMaxSize()) {
        GenreContent(
            state, onBack, onAlbum,
            onPlayerSoon = { t ->
                if (genre != null) player.playTracks(genre.tracks, QueueContext("genre", genre.genre.id, genre.genre.name), startTrackId = t.id)
            },
            onRefresh = viewModel::refresh,
            onRetry = viewModel::retry,
            onLoadMore = viewModel::loadMore,
        )
    }
}

@Composable
fun GenreContent(
    state: GenreUiState,
    onBack: () -> Unit,
    onAlbum: (String) -> Unit,
    onPlayerSoon: (TrackSummary) -> Unit,
    onRefresh: () -> Unit,
    onRetry: () -> Unit,
    onLoadMore: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = SbTheme.colors
    SbScreenScaffold(
        "Genre", modifier, onBack = onBack,
        actions = { (state.load as? DetailState.Ready)?.data?.let { PinToHomeMoreButton(Pin.genre(it.genre.id), it.genre.name) } },
        onRefresh = onRefresh, refreshing = state.refreshing,
    ) {
        when (val load = state.load) {
            is DetailState.Ready -> {
                val d = load.data
                val list = rememberLazyListState()
                val columns = gridColumns(rememberSbWidthClass())
                LoadMoreEffect(list, enabled = state.hasMore, onLoadMore = onLoadMore)
                Column(Modifier.fillMaxSize()) {
                    MusicNoticeBanner(load.notice)
                    LazyColumn(Modifier.fillMaxSize(), list, contentPadding = PaddingValues(bottom = 24.dp)) {
                        item(key = "hero") {
                            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 16.dp)) {
                                Text(d.genre.name, color = c.text, style = MaterialTheme.typography.headlineMedium)
                                Text(
                                    "${albumCount(d.genre.albumCount)} · ${songCount(d.genre.trackCount)}",
                                    color = c.muted,
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                                StartRadioButton(RadioSeed("genre", d.genre.id), Modifier.padding(top = 12.dp), enabled = d.tracks.isNotEmpty())
                            }
                        }
                        if (d.albums.isNotEmpty()) {
                            item(key = "albums-h") { Box(Modifier.padding(horizontal = 16.dp)) { GridHeader("Albums") } }
                            items(d.albums.chunked(columns), key = { row -> "a:${row.first().id}" }) { row ->
                                Row(
                                    Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(bottom = 12.dp),
                                    horizontalArrangement = Arrangement.spacedBy(SbDimens.gap),
                                ) {
                                    row.forEach { a -> MusicAlbumCard(a, { onAlbum(a.id) }, Modifier.weight(1f)) }
                                    repeat(columns - row.size) { Spacer(Modifier.weight(1f)) }
                                }
                            }
                        }
                        item(key = "songs-h") { Box(Modifier.padding(horizontal = 16.dp)) { GridHeader("Songs") } }
                        items(d.tracks, key = { "s:${it.id}" }) { t ->
                            MusicTrackRow(t, liked = t.id in state.likedIds, onClick = { onPlayerSoon(t) })
                        }
                        if (state.loadingMore) item(key = "more") { SbLoading(Modifier.heightIn(min = 56.dp)) }
                    }
                }
            }
            else -> MusicDetailStatus(
                load, onRetry, onBack,
                notFound = "Genre not found",
                offlineBody = "This genre isn't saved on this phone.",
            )
        }
    }
}
