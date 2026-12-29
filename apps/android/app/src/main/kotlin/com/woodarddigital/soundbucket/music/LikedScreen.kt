package com.woodarddigital.soundbucket.music

import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.home.PinToHomeMoreButton
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.downloads.AutoRuleCard
import com.woodarddigital.soundbucket.downloads.DownloadButton
import com.woodarddigital.soundbucket.downloads.DownloadNote
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.ViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.LikedList
import com.woodarddigital.soundbucket.core.data.LikedQuery
import com.woodarddigital.soundbucket.core.data.MusicRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.database.dao.LikedSort
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatAlbumLength
import com.woodarddigital.soundbucket.core.designsystem.songCount
import com.woodarddigital.soundbucket.core.network.CoverSize
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import com.woodarddigital.soundbucket.core.model.RadioSeed
import com.woodarddigital.soundbucket.core.model.TrackSummary
import com.woodarddigital.soundbucket.core.player.QueueContext
import com.woodarddigital.soundbucket.player.LocalPlayerUi

data class LikedUiState(
    val query: LikedQuery = LikedQuery(),
    val load: DetailState<LikedList> = DetailState.Loading,
    val hasMore: Boolean = false,
    val loadingMore: Boolean = false,
    val refreshing: Boolean = false,
    val likedIds: Set<String> = emptySet(),
)

/** `12 songs[ · 47 min]`: the count from the server's total, the length when it is known. */
fun likedMeta(list: LikedList): String {
    val count = songCount(list.total ?: list.tracks.size)
    return if (list.durationMs > 0) "$count · ${formatAlbumLength(list.durationMs)}" else count
}

fun LikedSort.label(): String = when (this) {
    LikedSort.LIKED -> "Recently liked"
    LikedSort.TITLE -> "Title"
    LikedSort.ARTIST -> "Artist"
    LikedSort.ALBUM -> "Album"
}

@OptIn(ExperimentalCoroutinesApi::class)
@HiltViewModel
class LikedViewModel @Inject constructor(private val repo: MusicRepository) : ViewModel() {
    private val query = MutableStateFlow(LikedQuery())
    private val results = MutableStateFlow<Map<LikedQuery, RefreshResult>>(emptyMap())
    private val refreshing = MutableStateFlow(false)
    private val loadingMore = MutableStateFlow(false)

    private val data = query.flatMapLatest { q ->
        combine(repo.observeLiked(q), repo.observeLikedPaging(q), repo.observeLikedIds()) { list, page, ids ->
            Triple(q, list to page.hasMore, ids)
        }
    }

    val state: StateFlow<LikedUiState> = combine(data, results, refreshing, loadingMore) { (q, listAndMore, ids), res, busy, more ->
        val (list, hasMore) = listAndMore
        val result = res[q]
        // `total` is set once page one was fetched, even for an empty list: that is a cached answer, not "never loaded".
        val usable = list.takeIf { it.tracks.isNotEmpty() || it.total != null }
        LikedUiState(q, detailState(usable, result, "Liked Songs", "Couldn't load Liked Songs"), hasMore, more, busy, ids)
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), LikedUiState())

    init {
        viewModelScope.launch {
            query.collectLatest { q -> record(q, repo.refreshLiked(q, force = false)) }
        }
    }

    private fun record(q: LikedQuery, r: RefreshResult) {
        results.update { it + (q to r) }
    }

    /** Choosing a sort resets the order to that sort's natural one. */
    fun onSort(sort: LikedSort) {
        query.value = LikedQuery(sort = sort)
    }

    fun onOrder(descending: Boolean) {
        query.update { it.copy(descending = descending) }
    }

    fun refresh() {
        val q = query.value
        viewModelScope.launch {
            refreshing.value = true
            try {
                record(q, repo.refreshLiked(q, force = true))
            } finally {
                refreshing.value = false
            }
        }
    }

    fun retry() {
        val q = query.value
        results.update { it - q }
        viewModelScope.launch { record(q, repo.refreshLiked(q, force = true)) }
    }

    fun loadMore() {
        if (loadingMore.value) return
        val q = query.value
        loadingMore.value = true
        viewModelScope.launch {
            try {
                if (repo.observeLikedPaging(q).first().hasMore) {
                    val r = repo.loadMoreLiked(q)
                    if (r !is RefreshResult.Ok) record(q, r)
                }
            } finally {
                loadingMore.value = false
            }
        }
    }
}

@Composable
fun LikedScreen(onBack: () -> Unit, viewModel: LikedViewModel = hiltViewModel()) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val player = LocalPlayerUi.current
    val liked = (state.load as? DetailState.Ready)?.data
    Box(Modifier.fillMaxSize()) {
        LikedContent(
            state, onBack,
            onSort = viewModel::onSort,
            onOrder = viewModel::onOrder,
            onPlayerSoon = { t ->
                if (liked != null) player.playTracks(liked.tracks, QueueContext("liked", "liked", "Liked Songs"), startTrackId = t?.id, open = t == null)
            },
            onRefresh = viewModel::refresh,
            onRetry = viewModel::retry,
            onLoadMore = viewModel::loadMore,
        )
    }
}

@Composable
fun LikedContent(
    state: LikedUiState,
    onBack: () -> Unit,
    onSort: (LikedSort) -> Unit,
    onOrder: (Boolean) -> Unit,
    /** A tapped song, or null for the Play button (from the top). */
    onPlayerSoon: (TrackSummary?) -> Unit,
    onRefresh: () -> Unit,
    onRetry: () -> Unit,
    onLoadMore: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = SbTheme.colors
    SbScreenScaffold(
        "Liked Songs", modifier, onBack = onBack,
        actions = {
            val ready = (state.load as? DetailState.Ready)?.data
            if (ready != null) {
                val shareUi = com.woodarddigital.soundbucket.shares.LocalShareUi.current
                val sharePlaylist = com.woodarddigital.soundbucket.shares.playlistShareEnabled()
                // The list pages in as you scroll: the longest song is only known once every song is here.
                val target = if (sharePlaylist) {
                    com.woodarddigital.soundbucket.shares.playlistShareTarget(
                        com.woodarddigital.soundbucket.shares.LikedPlaylistShareId, "Liked Songs",
                        ready.total ?: ready.tracks.size, ready.tracks, complete = !state.hasMore,
                    )
                } else null
                val nfc = com.woodarddigital.soundbucket.nfc.nfcTagEntries(
                    com.woodarddigital.soundbucket.nfc.playlistNfcTarget(com.woodarddigital.soundbucket.nfc.LikedTagId, "Liked Songs"),
                )
                PinToHomeMoreButton(
                    Pin.liked(), "Liked Songs",
                    extra = listOfNotNull(
                        target?.let { t -> MenuEntry(com.woodarddigital.soundbucket.shares.SharePlaylistLabel, SbIcon.Share, tag = "liked_share") { shareUi.open(t) } },
                    ) + nfc,
                )
            }
        },
        onRefresh = onRefresh, refreshing = state.refreshing,
    ) {
        when (val load = state.load) {
            is DetailState.Ready -> {
                val list = load.data
                val lazy = rememberLazyListState()
                LoadMoreEffect(lazy, enabled = state.hasMore, onLoadMore = onLoadMore)
                Column(Modifier.fillMaxSize()) {
                    MusicNoticeBanner(load.notice)
                    LazyColumn(Modifier.fillMaxSize(), lazy, contentPadding = PaddingValues(bottom = 24.dp)) {
                        item(key = "hero") {
                            MusicHero("Liked Songs", size = 200.dp) { m ->
                                MusicPlaylistArt("Liked Songs", null, null, m, liked = true, size = CoverSize.Full)
                            }
                        }
                        item(key = "title") {
                            Column(Modifier.padding(horizontal = 16.dp)) {
                                Text("Liked Songs", color = c.text, style = MaterialTheme.typography.headlineSmall)
                                Text(likedMeta(list), color = c.muted, style = MaterialTheme.typography.bodyMedium)
                                val downloadable = list.tracks.any { it.canDownload }
                                DownloadNote(DownloadKind.LIKED, DownloadKind.LIKED, "playlist", downloadable)
                                Row(
                                    Modifier.fillMaxWidth().padding(top = 14.dp),
                                    horizontalArrangement = Arrangement.Start,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    DownloadButton(DownloadKind.LIKED, DownloadKind.LIKED, downloadable, "Liked Songs")
                                    // Keeps Play on the right whether or not the download button shows.
                                    Spacer(Modifier.weight(1f))
                                    MusicPlayButton("Play Liked Songs", { onPlayerSoon(null) }, enabled = list.tracks.isNotEmpty())
                                }
                                Row(Modifier.fillMaxWidth().padding(top = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    StartRadioButton(RadioSeed("liked"), enabled = list.tracks.isNotEmpty())
                                }
                                if (downloadable) {
                                    AutoRuleCard(AutoRuleKind.LIKED, DownloadKind.LIKED, "Liked Songs", Modifier.padding(top = 8.dp))
                                }
                                Row(
                                    Modifier.fillMaxWidth().padding(top = 8.dp),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    MusicSelect(
                                        label = "Sort",
                                        options = LikedSort.entries.map { it to it.label() },
                                        selected = state.query.sort,
                                        onSelect = onSort,
                                    )
                                    MusicSelect(
                                        label = "Order",
                                        options = listOf(false to "Ascending", true to "Descending"),
                                        selected = state.query.descending,
                                        onSelect = onOrder,
                                    )
                                }
                            }
                        }
                        if (list.tracks.isEmpty()) {
                            item(key = "empty") { SbEmptyState("Tap the heart on any song to save it here.", modifier = Modifier.padding(top = 24.dp)) }
                        } else {
                            items(list.tracks, key = { it.id }) { t ->
                                MusicTrackRow(t, liked = t.id in state.likedIds, onClick = { onPlayerSoon(t) })
                            }
                        }
                        if (state.loadingMore) item(key = "more") { SbLoading(Modifier.heightIn(min = 56.dp)) }
                    }
                }
            }
            else -> MusicDetailStatus(
                load, onRetry, onBack,
                notFound = "Liked Songs not found",
                offlineBody = "Liked Songs isn't available without a connection yet.",
            )
        }
    }
}
