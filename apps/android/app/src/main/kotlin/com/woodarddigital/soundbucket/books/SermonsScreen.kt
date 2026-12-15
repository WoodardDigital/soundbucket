package com.woodarddigital.soundbucket.books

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
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSectionHeader
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.ItemSummary

/** The Sermons tab. */
@Composable
fun SermonsScreen(onBook: (String) -> Unit, vm: SermonsViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    SermonsContent(state, onBook = onBook, onQuery = vm::setQuery, onRefresh = vm::refresh)
}

/** The Sermons list drawn from [state] alone: a search field, then preachers with their messages newest first. */
@Composable
fun SermonsContent(
    state: BooksUiState,
    onBook: (String) -> Unit = {},
    onQuery: (String) -> Unit = {},
    onRefresh: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    SbScreenScaffold(title = "Sermons", modifier = modifier, onRefresh = onRefresh, refreshing = state.refreshing) {
        val groups = remember(state.books, state.phase) {
            if (state.phase == BooksPhase.Content) groupByPreacher(state.books) else emptyList()
        }
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
            state.banner?.let { b -> item(key = "banner") { Banner(b) } }
            item(key = "search") {
                Box(Modifier.padding(horizontal = SbDimens.screenPadding, vertical = 12.dp)) {
                    SearchField(state.query, onQuery, SERMONS_SEARCH_HINT, "Search sermons")
                }
            }
            when (state.phase) {
                BooksPhase.Loading -> item(key = "loading") { SbLoading(Modifier.padding(top = 48.dp)) }
                BooksPhase.Error -> item(key = "error") {
                    SbErrorState(state.errorMessage ?: SERMONS_ERROR_OTHER, onRefresh, Modifier.padding(top = 32.dp))
                }
                BooksPhase.Empty -> item(key = "empty") {
                    Text(
                        SERMONS_EMPTY,
                        color = SbTheme.colors.muted,
                        fontSize = 14.sp,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 40.dp),
                        textAlign = TextAlign.Center,
                    )
                }
                BooksPhase.Content -> {
                    groups.forEach { group ->
                        item(key = "g:${group.name}") { SbSectionHeader(group.name, Modifier.padding(top = 10.dp)) }
                        items(group.items, key = { "${group.name}:${it.id}" }) { m -> SermonRow(m) { onBook(m.id) } }
                    }
                    if (state.loading) item(key = "footer") { FooterSpinner() }
                }
            }
        }
    }
}

/** "1h 5m" / "42m" / "30s", as the web's `formatDuration`. */
fun sermonDuration(ms: Long): String {
    val total = Math.max(0L, Math.round(ms / 1000.0))
    val h = total / 3600
    val m = (total % 3600) / 60
    return when {
        h > 0 -> "${h}h ${m}m"
        m > 0 -> "${m}m"
        else -> "${total}s"
    }
}

/** A message row: cover, title, series if any, then duration and "NN% listened" / "Finished" / "Not started". */
@Composable
fun SermonRow(item: ItemSummary, onClick: () -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 60.dp)
            .padding(horizontal = SbDimens.screenPadding, vertical = 8.dp),
        verticalAlignment = androidx.compose.ui.Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        BookCover(item, Modifier.size(56.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(item.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            item.series.firstOrNull()?.let {
                Text(it.name, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text(
                "${sermonDuration(item.durationMs)} · ${bookStatusText(item)}",
                color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
    }
}
