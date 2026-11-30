package com.woodarddigital.soundbucket.podcasts

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridScope
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbTopBarAction
import com.woodarddigital.soundbucket.music.LocalLibraryUi
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.layout
import androidx.compose.ui.unit.dp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.player.LocalPlayerUi
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSectionHeader
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.SbWidthClass
import com.woodarddigital.soundbucket.core.designsystem.rememberSbWidthClass
import com.woodarddigital.soundbucket.shell.OFFLINE_TEXT

/** Strings of the Podcasts tab, shared with the tests. */
object PodcastsText {
    const val Title = "Podcasts"
    const val Unavailable = "Podcasts aren't available on this server."
    const val AskAdmin = "Ask an admin to set up a podcast library."
    const val CreateLibrary = "To add podcasts, first create a podcast library."
    const val None = "No podcasts yet."
    const val NotFollowing = "You're not following anything yet. Pick a show below."
}

/** The Podcasts tab, wired to its ViewModel. */
@Composable
fun PodcastsScreen(onShow: (String) -> Unit, vm: PodcastsViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    DisposableEffect(vm) {
        vm.onShown()
        onDispose { vm.onHidden() }
    }
    PodcastsContent(
        state = state,
        onShow = onShow,
        onRetry = vm::retry,
        onRefresh = vm::onPullRefresh,
        onLoadMore = vm::loadMoreLatest,
    )
}

/**
 * Stateless Podcasts tab. One lazy grid holds everything: tiles take one cell (3 on a phone, as many as fit 176 dp
 * from 600 dp up), headers, notes and episode rows span the full width. A play button starts the episode.
 */
@Composable
fun PodcastsContent(
    state: PodcastsUiState,
    onShow: (String) -> Unit,
    onRetry: () -> Unit,
    onRefresh: () -> Unit,
    onLoadMore: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val notice = rememberNotice()
    val player = LocalPlayerUi.current
    val ready = state as? PodcastsUiState.Ready
    val ui = LocalLibraryUi.current
    val libraries by remember(ui) { ui.podcastLibraries }.collectAsState(emptyList())
    val offline by ui.offline.collectAsState()
    var adding by remember { mutableStateOf(false) }
    SbScreenScaffold(
        PodcastsText.Title,
        modifier,
        actions = {
            // Anyone with a podcast library may add a feed (saving episodes depends on their storage). Needs the network.
            if (ready != null && libraries.isNotEmpty()) {
                SbTopBarAction(SbIcon.Plus, if (offline) "Add podcast (you're offline)" else "Add podcast") {
                    if (offline) notice.show(PodcastDetailText.Offline) else adding = true
                }
            }
        },
        onRefresh = if (state is PodcastsUiState.Loading) null else onRefresh,
        refreshing = ready?.refreshing == true,
    ) {
        when (state) {
            PodcastsUiState.Loading -> SbLoading(Modifier.padding(top = 96.dp))
            is PodcastsUiState.Unavailable -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
                SbEmptyState(
                    PodcastsText.Unavailable,
                    if (state.isAdmin && !state.hasLibrary) PodcastsText.CreateLibrary else PodcastsText.AskAdmin,
                    Modifier.padding(top = 96.dp),
                )
            }
            is PodcastsUiState.Error -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
                SbErrorState(state.message, onRetry, Modifier.padding(top = 96.dp))
            }
            is PodcastsUiState.Ready -> ReadyGrid(state, onShow, onLoadMore) { player.playEpisode(it.id) }
        }
        NoticeHost(notice)
    }
    if (adding) {
        AddPodcastSheet(
            ready?.capabilities ?: com.woodarddigital.soundbucket.core.model.PodcastCapabilities(enabled = true),
            onDismiss = { adding = false },
            onAdded = onShow,
        )
    }
}

@Composable
private fun ReadyGrid(state: PodcastsUiState.Ready, onShow: (String) -> Unit, onLoadMore: () -> Unit, onPlay: (EpisodeSummary) -> Unit) {
    val wide = rememberSbWidthClass() != SbWidthClass.Compact
    val columns = if (wide) GridCells.Adaptive(176.dp) else GridCells.Fixed(3)
    LazyVerticalGrid(
        columns = columns,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = SbDimens.screenPadding, end = SbDimens.screenPadding, bottom = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(if (wide) 18.dp else 12.dp),
        verticalArrangement = Arrangement.spacedBy(if (wide) 24.dp else 16.dp),
    ) {
        when (val b = state.banner) {
            PodcastsBanner.Offline -> full("banner") { SbBanner(OFFLINE_TEXT, kind = SbBannerKind.Offline) }
            is PodcastsBanner.Failed -> full("banner") { SbBanner(b.message, kind = SbBannerKind.Error) }
            null -> Unit
        }
        full("h_subs") { SbSectionHeader("Subscriptions") }
        when {
            state.isEmpty -> full("empty") { Note(PodcastsText.None) }
            state.followed.isEmpty() -> full("none_followed") { Note(PodcastsText.NotFollowing) }
            else -> tiles(state.followed, onShow)
        }
        if (state.others.isNotEmpty()) {
            full("h_more") { SbSectionHeader("More on this server") }
            tiles(state.others, onShow)
        }
        if (state.latest.isNotEmpty()) {
            full("h_latest") { SbSectionHeader("Latest episodes") }
            items(state.latest, key = { "ep_${it.id}" }, span = { GridItemSpan(maxLineSpan) }) { ep ->
                Box(Modifier.fullBleed()) { EpisodeListRow(ep, onOpenShow = { onShow(ep.podcastId) }, onPlay = { onPlay(ep) }) }
            }
        }
        if (state.hasMoreLatest || state.loadingMore) {
            full("more") {
                // Composed when the end of the list scrolls into view; each new page re-keys it for the next one.
                LaunchedEffect(state.latest.size) { onLoadMore() }
                SbLoading(Modifier.padding(vertical = 8.dp))
            }
        }
    }
}

private fun LazyGridScope.tiles(shows: List<com.woodarddigital.soundbucket.core.model.PodcastSummary>, onShow: (String) -> Unit) {
    items(shows, key = { "show_${it.id}" }) { s ->
        ShowTile(s, onClick = { onShow(s.id) })
    }
}

/** A full-width item: it spans every column and cancels the grid's side padding (its own content pads itself). */
private fun LazyGridScope.full(key: String, content: @Composable () -> Unit) {
    item(key = key, span = { GridItemSpan(maxLineSpan) }) { Box(Modifier.fullBleed()) { content() } }
}

private fun Modifier.fullBleed(inset: androidx.compose.ui.unit.Dp = SbDimens.screenPadding): Modifier = layout { measurable, constraints ->
    val extra = inset.roundToPx() * 2
    val placeable = measurable.measure(
        constraints.copy(minWidth = constraints.minWidth + extra, maxWidth = constraints.maxWidth + extra),
    )
    layout(constraints.maxWidth, placeable.height) { placeable.place(-extra / 2, 0) }
}

@Composable
private fun Note(text: String) {
    Text(text, color = SbTheme.colors.muted, style = androidx.compose.material3.MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(horizontal = SbDimens.screenPadding, vertical = 8.dp))
}
