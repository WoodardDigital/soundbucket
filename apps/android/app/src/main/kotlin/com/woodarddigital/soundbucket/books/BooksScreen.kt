package com.woodarddigital.soundbucket.books

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.core.database.dao.BookSort
import com.woodarddigital.soundbucket.core.database.dao.BookStatus
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbChip
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbMenuItem
import com.woodarddigital.soundbucket.core.designsystem.SbMenuSheet
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSectionHeader
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.gridColumns
import com.woodarddigital.soundbucket.core.designsystem.rememberSbWidthClass
import com.woodarddigital.soundbucket.core.model.ItemSummary
import com.woodarddigital.soundbucket.core.network.CoverSize

/** Test tags on the Books list, for UI tests. */
object BooksTags {
    const val Search = "books_search"
    const val Grid = "books_grid"
    const val LibraryPill = "books_library_pill"
}

/** Everything a tap on the Books list can do. */
data class BooksActions(
    val onBook: (String) -> Unit = {},
    val onQuery: (String) -> Unit = {},
    val onSort: (BookSort) -> Unit = {},
    val onStatus: (BookStatus) -> Unit = {},
    val onView: (BooksView) -> Unit = {},
    val onLibrary: (String?) -> Unit = {},
    val onRefresh: () -> Unit = {},
    val onRetry: () -> Unit = {},
    val onLoadMore: () -> Unit = {},
) {
    companion object {
        val None = BooksActions()
    }
}

/** The Books tab. */
@Composable
fun BooksScreen(onBook: (String) -> Unit, vm: BooksViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    BooksContent(
        state,
        BooksActions(
            onBook = onBook,
            onQuery = vm::setQuery,
            onSort = vm::setSort,
            onStatus = vm::setStatus,
            onView = vm::setView,
            onLibrary = vm::pickLibrary,
            onRefresh = vm::refresh,
            onRetry = vm::refresh,
            onLoadMore = vm::loadMore,
        ),
    )
}

private sealed interface BooksSheet {
    data object Library : BooksSheet
    data object Sort : BooksSheet
}

/** The Books list drawn from [state] alone. */
@Composable
fun BooksContent(state: BooksUiState, actions: BooksActions = BooksActions.None, modifier: Modifier = Modifier) {
    var sheet by remember { mutableStateOf<BooksSheet?>(null) }
    SbScreenScaffold(
        title = "Books",
        modifier = modifier,
        actions = {
            if (state.showLibrarySwitcher) LibraryPill(state.libraryName) { sheet = BooksSheet.Library }
        },
        onRefresh = actions.onRefresh,
        refreshing = state.refreshing,
    ) {
        val header: @Composable () -> Unit = {
            BooksHeader(state, actions, onSort = { sheet = BooksSheet.Sort })
        }
        if (state.phase == BooksPhase.Content && state.view == BooksView.GRID) {
            BookGrid(state, actions, header)
        } else {
            BooksColumn(state, actions, header)
        }
    }
    when (sheet) {
        BooksSheet.Library -> SbMenuSheet(
            items = buildList {
                add(SbMenuItem(ALL_LIBRARIES, if (state.libraryId == null) SbIcon.Check else null) { actions.onLibrary(null) })
                state.libraries.forEach { lib ->
                    add(SbMenuItem(lib.name, if (lib.id == state.libraryId) SbIcon.Check else null) { actions.onLibrary(lib.id) })
                }
            },
            onDismiss = { sheet = null },
            title = "Book libraries",
        )
        BooksSheet.Sort -> SbMenuSheet(
            items = BookSort.entries.map { s ->
                SbMenuItem(s.label, if (s == state.sort) SbIcon.Check else null) { actions.onSort(s) }
            },
            onDismiss = { sheet = null },
            title = "Sort by",
        )
        null -> Unit
    }
}

@Composable
private fun BookGrid(state: BooksUiState, actions: BooksActions, header: @Composable () -> Unit) {
    val columns = gridColumns(rememberSbWidthClass())
    val gridState = rememberLazyGridState()
    val nearEnd by remember {
        derivedStateOf {
            val info = gridState.layoutInfo
            val last = info.visibleItemsInfo.lastOrNull()?.index ?: 0
            info.totalItemsCount > 0 && last >= info.totalItemsCount - 6
        }
    }
    LaunchedEffect(nearEnd, state.books.size) { if (nearEnd) actions.onLoadMore() }
    LazyVerticalGrid(
        columns = GridCells.Fixed(columns),
        state = gridState,
        modifier = Modifier.fillMaxSize().testTag(BooksTags.Grid),
        contentPadding = PaddingValues(start = SbDimens.screenPadding, end = SbDimens.screenPadding, bottom = 24.dp),
        horizontalArrangement = Arrangement.spacedBy(14.dp),
        verticalArrangement = Arrangement.spacedBy(20.dp),
    ) {
        state.banner?.let { b -> item(key = "banner", span = { GridItemSpan(maxLineSpan) }) { Banner(b) } }
        item(key = "header", span = { GridItemSpan(maxLineSpan) }) { header() }
        items(state.books, key = { it.id }) { book -> BookCard(book) { actions.onBook(book.id) } }
        if (state.loading) item(key = "footer", span = { GridItemSpan(maxLineSpan) }) { FooterSpinner() }
    }
}

@Composable
private fun BooksColumn(state: BooksUiState, actions: BooksActions, header: @Composable () -> Unit) {
    val groups = remember(state.books, state.phase) {
        if (state.phase == BooksPhase.Content) groupBySeries(state.books) else emptyList()
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
        state.banner?.let { b -> item(key = "banner") { Banner(b) } }
        item(key = "header") { Box(Modifier.padding(horizontal = SbDimens.screenPadding)) { header() } }
        when (state.phase) {
            BooksPhase.Loading -> item(key = "loading") { SbLoading(Modifier.padding(top = 48.dp)) }
            BooksPhase.Error -> item(key = "error") {
                SbErrorState(state.errorMessage ?: BOOKS_ERROR_OTHER, actions.onRetry, Modifier.padding(top = 32.dp))
            }
            BooksPhase.Empty -> item(key = "empty") {
                Text(
                    BOOKS_EMPTY,
                    color = SbTheme.colors.muted,
                    fontSize = 14.sp,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 40.dp),
                    textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                )
            }
            BooksPhase.Content -> {
                // Only the series view reaches here with content; the grid has its own composable.
                groups.forEach { group ->
                    item(key = "g:${group.name}") { SbSectionHeader(group.name, Modifier.padding(top = 10.dp)) }
                    items(group.items, key = { "${group.name}:${it.id}" }) { book -> BookRow(book) { actions.onBook(book.id) } }
                }
                if (state.loading) item(key = "footer") { FooterSpinner() }
            }
        }
    }
}

@Composable
internal fun Banner(b: BooksBanner) {
    SbBanner(b.text, kind = b.kind)
}

@Composable
internal fun FooterSpinner() {
    Box(Modifier.fillMaxWidth().height(56.dp), contentAlignment = Alignment.Center) {
        CircularProgressIndicator(Modifier.size(24.dp), color = SbTheme.colors.accent, strokeWidth = 2.5.dp)
    }
}

@Composable
private fun BooksHeader(state: BooksUiState, actions: BooksActions, onSort: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        SearchField(state.query, actions.onQuery)
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
            SortPicker(state.sort, onSort)
            ViewToggle(state.view, actions.onView)
        }
        LazyRow(
            Modifier.fillMaxWidth().padding(bottom = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(BookStatus.entries, key = { it.name }) { s ->
                SbChip(s.label, selected = s == state.status, onClick = { actions.onStatus(s) })
            }
        }
    }
}

@Composable
private fun LibraryPill(name: String, onClick: () -> Unit) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(50)
    Row(
        Modifier
            .padding(end = 8.dp)
            .heightIn(min = 40.dp)
            .clip(shape)
            .background(c.topbarText.copy(alpha = 0.14f), shape)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "Switch library, current: $name" }
            .testTag(BooksTags.LibraryPill)
            .padding(start = 14.dp, end = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(name, color = c.topbarText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 150.dp))
        SbIconView(SbIcon.Down, c.topbarText, size = 18.dp)
    }
}

@Composable
internal fun SearchField(
    query: String,
    onQuery: (String) -> Unit,
    hint: String = BOOKS_SEARCH_HINT,
    label: String = "Search books",
) {
    val c = SbTheme.colors
    var text by rememberSaveable { mutableStateOf(query) }
    val shape = RoundedCornerShape(22.dp)
    Row(
        Modifier.fillMaxWidth().height(44.dp).background(c.chip, shape).padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        SbIconView(SbIcon.Search, c.muted, size = 18.dp)
        BasicTextField(
            value = text,
            onValueChange = {
                text = it
                onQuery(it)
            },
            singleLine = true,
            textStyle = TextStyle(color = c.text, fontSize = 14.sp),
            cursorBrush = SolidColor(c.accent),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Text, imeAction = ImeAction.Search, autoCorrectEnabled = false),
            keyboardActions = KeyboardActions(),
            modifier = Modifier.weight(1f).testTag(BooksTags.Search).semantics { contentDescription = label },
            decorationBox = { inner ->
                Box(contentAlignment = Alignment.CenterStart) {
                    if (text.isEmpty()) Text(hint, color = c.dim, fontSize = 14.sp)
                    inner()
                }
            },
        )
    }
}

@Composable
private fun SortPicker(sort: BookSort, onClick: () -> Unit) {
    val c = SbTheme.colors
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Sort", color = c.muted, fontSize = 12.sp)
        Row(
            Modifier
                .heightIn(min = 44.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(c.chip, RoundedCornerShape(8.dp))
                .clickable(role = Role.DropdownList, onClick = onClick)
                .semantics { contentDescription = "Sort: ${sort.label}" }
                .padding(start = 12.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(sort.label, color = c.text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            SbIconView(SbIcon.Down, c.muted, size = 18.dp)
        }
    }
}

@Composable
private fun ViewToggle(view: BooksView, onView: (BooksView) -> Unit) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(8.dp)
    Row(Modifier.clip(shape).background(c.chip, shape).padding(2.dp)) {
        ViewButton("Grid view", BooksView.GRID, view, onView)
        ViewButton("Series view", BooksView.SERIES, view, onView)
    }
}

@Composable
private fun ViewButton(label: String, mode: BooksView, current: BooksView, onView: (BooksView) -> Unit) {
    val c = SbTheme.colors
    val on = mode == current
    val shape = RoundedCornerShape(6.dp)
    Box(
        Modifier
            .size(44.dp, 40.dp)
            .clip(shape)
            .background(if (on) c.surface2 else Color.Transparent, shape)
            .clickable(role = Role.Button) { onView(mode) }
            .semantics {
                contentDescription = label
                selected = on
            },
        contentAlignment = Alignment.Center,
    ) {
        ViewGlyph(mode == BooksView.GRID, if (on) c.text else c.muted)
    }
}

/** The grid and rows glyphs of the mockup (not in the shared icon set), drawn on a 24-unit canvas. */
@Composable
private fun ViewGlyph(grid: Boolean, tint: Color, size: Dp = 18.dp) {
    Canvas(Modifier.size(size)) {
        val u = this.size.width / 24f
        val stroke = Stroke(width = 2f * u, cap = StrokeCap.Round)
        if (grid) {
            for (x in listOf(4f, 13f)) for (y in listOf(4f, 13f)) {
                drawRoundRect(tint, Offset(x * u, y * u), Size(7f * u, 7f * u), CornerRadius(1f * u), style = stroke)
            }
        } else {
            drawLine(tint, Offset(4f * u, 6f * u), Offset(20f * u, 6f * u), 2f * u, StrokeCap.Round)
            drawLine(tint, Offset(4f * u, 12f * u), Offset(20f * u, 12f * u), 2f * u, StrokeCap.Round)
            drawLine(tint, Offset(4f * u, 18f * u), Offset(14f * u, 18f * u), 2f * u, StrokeCap.Round)
        }
    }
}

/** A cover with the progress line over its bottom edge, shown while a book is started and not finished. */
@Composable
internal fun BookCover(book: ItemSummary, modifier: Modifier) {
    val pct = bookPercent(book.progress)
    Box(modifier) {
        SbCover(book.id, book.coverHash, book.title, CoverSize.Thumb, Modifier.fillMaxWidth())
        if (pct > 0 && !bookFinished(book)) {
            SbProgressBar(pct / 100f, Modifier.align(Alignment.BottomCenter), height = 4.dp)
        }
    }
}

/** A grid card: cover, title, authors and "NN% listened" / "Finished" / "Not started". */
@Composable
fun BookCard(book: ItemSummary, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val c = SbTheme.colors
    Column(
        modifier.clickable(role = Role.Button, onClick = onClick),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        BookCover(book, Modifier.fillMaxWidth().padding(bottom = 6.dp))
        Text(book.title, color = c.text, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(authorsText(book), color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(bookStatusText(book), color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** A series-view row: 56 dp cover, title, authors, status. */
@Composable
fun BookRow(book: ItemSummary, onClick: () -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 60.dp)
            .padding(horizontal = SbDimens.screenPadding, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        BookCover(book, Modifier.size(56.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(book.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(authorsText(book), color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(bookStatusText(book), color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}
