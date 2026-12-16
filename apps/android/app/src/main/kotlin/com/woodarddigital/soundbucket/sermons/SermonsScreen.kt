package com.woodarddigital.soundbucket.sermons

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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.books.Banner
import com.woodarddigital.soundbucket.books.FooterSpinner
import com.woodarddigital.soundbucket.books.SearchField
import com.woodarddigital.soundbucket.common.KitPill
import com.woodarddigital.soundbucket.core.database.dao.SermonStatus
import com.woodarddigital.soundbucket.core.designsystem.SbChip
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.SermonSummary
import com.woodarddigital.soundbucket.core.network.CoverSize

/** Test tags on the Sermons list, for UI tests. */
object SermonsTags {
    const val List = "sermons_list"
    const val Search = "books_search" // the shared SearchField carries this tag
    const val PreacherChips = "sermons_preacher_chips"
    const val SeriesChips = "sermons_series_chips"
    const val StatusChips = "sermons_status_chips"
    const val Played = "sermon_played_badge"
    const val Progress = "sermon_progress"
    fun row(id: String) = "sermon_row_$id"
}

/** Everything a tap on the Sermons list can do. */
data class SermonsActions(
    val onSermon: (String) -> Unit = {},
    val onQuery: (String) -> Unit = {},
    val onStatus: (SermonStatus) -> Unit = {},
    val onPreacher: (String?) -> Unit = {},
    val onSeries: (String?) -> Unit = {},
    val onRefresh: () -> Unit = {},
    val onRetry: () -> Unit = {},
    val onLoadMore: () -> Unit = {},
) {
    companion object {
        val None = SermonsActions()
    }
}

/** The Sermons tab. */
@Composable
fun SermonsScreen(onSermon: (String) -> Unit, vm: SermonsViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    SermonsContent(
        state,
        SermonsActions(
            onSermon = onSermon,
            onQuery = vm::setQuery,
            onStatus = vm::setStatus,
            onPreacher = vm::pickPreacher,
            onSeries = vm::pickSeries,
            onRefresh = vm::refresh,
            onRetry = vm::refresh,
            onLoadMore = vm::loadMore,
        ),
    )
}

/** The Sermons list drawn from [state] alone: search and filters on top, then every sermon newest first. */
@Composable
fun SermonsContent(state: SermonsUiState, actions: SermonsActions = SermonsActions.None, modifier: Modifier = Modifier) {
    SbScreenScaffold(title = SERMONS_TITLE, modifier = modifier, onRefresh = actions.onRefresh, refreshing = state.refreshing) {
        val listState = rememberLazyListState()
        LaunchedEffect(listState, state.sermons.size) {
            snapshotFlow { listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0 }.collect { last ->
                if (state.sermons.isNotEmpty() && last >= listState.layoutInfo.totalItemsCount - LOAD_MORE_AHEAD) actions.onLoadMore()
            }
        }
        LazyColumn(Modifier.fillMaxSize().testTag(SermonsTags.List), state = listState, contentPadding = PaddingValues(bottom = 24.dp)) {
            state.banner?.let { b -> item(key = "banner") { Banner(b) } }
            item(key = "header") { Header(state, actions) }
            when (state.phase) {
                SermonsPhase.Loading -> item(key = "loading") { SbLoading(Modifier.padding(top = 48.dp)) }
                SermonsPhase.Error -> item(key = "error") {
                    SbErrorState(state.errorMessage ?: SERMONS_ERROR_OTHER, actions.onRetry, Modifier.padding(top = 32.dp))
                }
                SermonsPhase.Empty -> item(key = "empty") { SbEmptyState(state.emptyText(), modifier = Modifier.padding(top = 32.dp)) }
                SermonsPhase.Content -> {
                    items(state.sermons, key = { it.id }) { s -> SermonRow(s) { actions.onSermon(s.id) } }
                    if (state.loading) item(key = "footer") { FooterSpinner() }
                }
            }
        }
    }
}

private const val LOAD_MORE_AHEAD = 6

@Composable
private fun Header(state: SermonsUiState, actions: SermonsActions) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding).padding(top = 12.dp, bottom = 4.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        SearchField(state.query, actions.onQuery, SERMONS_SEARCH_HINT, SERMONS_SEARCH_LABEL)
        if (state.preachers.isNotEmpty()) {
            LazyRow(Modifier.fillMaxWidth().testTag(SermonsTags.PreacherChips), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                item(key = "all-preachers") { SbChip(ALL_PREACHERS, selected = state.preacherId == null, onClick = { actions.onPreacher(null) }) }
                items(state.preachers, key = { "p:${it.id}" }) { p ->
                    SbChip(p.name, selected = state.preacherId == p.id, onClick = { actions.onPreacher(p.id) })
                }
            }
        }
        if (state.series.isNotEmpty()) {
            LazyRow(Modifier.fillMaxWidth().testTag(SermonsTags.SeriesChips), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                item(key = "all-series") { SbChip(ALL_SERIES, selected = state.seriesId == null, onClick = { actions.onSeries(null) }) }
                items(state.series, key = { "s:${it.id}" }) { s ->
                    SbChip(s.name, selected = state.seriesId == s.id, onClick = { actions.onSeries(s.id) })
                }
            }
        }
        LazyRow(Modifier.fillMaxWidth().testTag(SermonsTags.StatusChips), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            items(SermonChipStatuses, key = { it.name }) { s ->
                SbChip(s.label, selected = s == state.status, onClick = { actions.onStatus(s) })
            }
        }
    }
}

/** A sermon row: cover, title, "preacher · series #n", "date · length", then a progress bar or the Played badge. */
@Composable
fun SermonRow(sermon: SermonSummary, onClick: () -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 60.dp)
            .padding(horizontal = SbDimens.screenPadding, vertical = 8.dp)
            .testTag(SermonsTags.row(sermon.id)),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SbCover(sermon.id, sermon.coverKey, sermon.title, CoverSize.Thumb, Modifier.size(56.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(sermon.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            sermon.byline().takeIf { it.isNotEmpty() }?.let {
                Text(it, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            sermon.meta().takeIf { it.isNotEmpty() }?.let {
                Text(it, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (sermonInProgress(sermon.progress)) {
                SbProgressBar(sermonPercent(sermon.progress) / 100f, Modifier.padding(top = 4.dp).testTag(SermonsTags.Progress), height = 3.dp)
            }
        }
        if (sermonPlayed(sermon.progress)) {
            Box(Modifier.testTag(SermonsTags.Played)) { KitPill(SERMON_PLAYED_BADGE, accent = true) }
        }
    }
}
