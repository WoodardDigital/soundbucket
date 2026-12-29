package com.woodarddigital.soundbucket.books

import com.woodarddigital.soundbucket.core.model.Pin
import com.woodarddigital.soundbucket.home.PinToHomeMoreButton
import com.woodarddigital.soundbucket.downloads.BookDownloadBlock
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import com.woodarddigital.soundbucket.common.KitConfirmDialog
import com.woodarddigital.soundbucket.common.KitTextAction
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.coverColors
import com.woodarddigital.soundbucket.core.designsystem.formatDuration
import com.woodarddigital.soundbucket.core.model.Bookmark
import com.woodarddigital.soundbucket.core.model.ItemDetail
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.home.rememberScreenSnackbar
import com.woodarddigital.soundbucket.player.LocalPlayerUi

/** Test tags on Book detail, for UI tests. */
object BookDetailTags {
    const val PlayButton = "book_play"
    const val FinishedButton = "book_finished"
    const val NotStartedButton = "book_not_started"
    const val ChaptersTab = "book_tab_chapters"
    const val BookmarksTab = "book_tab_bookmarks"
    const val MoreLess = "book_more_less"
}

data class BookDetailActions(
    val onBack: () -> Unit = {},
    val onRefresh: () -> Unit = {},
    val onRetry: () -> Unit = {},
    val onPlay: () -> Unit = {},
    /** Plays the book from a position: a chapter start or a bookmark. */
    val onPlayAt: (Long) -> Unit = {},
    val onToggleFinished: () -> Unit = {},
    val onTab: (BookTab) -> Unit = {},
    val onToggleDescription: () -> Unit = {},
    val onDeleteBookmark: (Bookmark) -> Unit = {},
    val onMarkNotStarted: () -> Unit = {},
) {
    companion object {
        val None = BookDetailActions()
    }
}

@Composable
fun BookDetailScreen(onBack: () -> Unit, onSermon: () -> Unit = {}, vm: BookDetailViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    val isSermon by vm.isSermon.collectAsStateWithLifecycle()
    LaunchedEffect(isSermon) { if (isSermon) onSermon() }
    val stub = rememberScreenSnackbar()
    val player = LocalPlayerUi.current
    LaunchedEffect(vm) {
        vm.messages.collect { message ->
            stub.host.currentSnackbarData?.dismiss()
            val result = stub.host.showSnackbar(message.text, actionLabel = if (message.undo != null) "Undo" else null)
            if (result == SnackbarResult.ActionPerformed && message.undo != null) vm.undoDelete(message.undo)
        }
    }
    Box(Modifier.fillMaxSize()) {
        BookDetailContent(
            state,
            BookDetailActions(
                onBack = onBack,
                onRefresh = vm::refresh,
                onRetry = vm::refresh,
                onPlay = { player.playBook(vm.bookId) },
                onPlayAt = { player.playBook(vm.bookId, startMs = it) },
                onToggleFinished = vm::toggleFinished,
                onTab = vm::selectTab,
                onToggleDescription = vm::toggleDescription,
                onDeleteBookmark = vm::deleteBookmark,
                onMarkNotStarted = vm::markNotStarted,
            ),
        )
        SnackbarHost(stub.host, Modifier.align(Alignment.BottomCenter))
    }
}

/** Book detail drawn from [state] alone. */
@Composable
fun BookDetailContent(state: BookDetailUiState, actions: BookDetailActions = BookDetailActions.None, modifier: Modifier = Modifier) {
    val detail = state.detail
    when {
        state.phase == BookDetailPhase.Loading || (state.phase == BookDetailPhase.Content && detail == null) ->
            SbScreenScaffold("Book", modifier, onBack = actions.onBack) { SbLoading(Modifier.padding(top = 96.dp)) }
        state.phase == BookDetailPhase.Failure -> SbScreenScaffold("Book", modifier, onBack = actions.onBack) {
            FailureView(state.failure ?: BookFailure.Error, actions)
        }
        detail != null -> BookBody(state, detail, actions, modifier)
    }
}

@Composable
private fun FailureView(failure: BookFailure, actions: BookDetailActions) {
    val buttons: @Composable () -> Unit = {
        Column(Modifier.widthIn(max = 260.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (failure == BookFailure.Error) SbSecondaryButton("Try again", actions.onRetry)
            SbSecondaryButton("Go back", actions.onBack)
        }
    }
    when (failure) {
        BookFailure.Offline -> SbEmptyState(BOOK_OFFLINE_TITLE, BOOK_OFFLINE_BODY, Modifier.padding(top = 64.dp), buttons)
        BookFailure.NotFound -> SbEmptyState(BOOK_NOT_FOUND, null, Modifier.padding(top = 64.dp), buttons)
        BookFailure.Error -> SbEmptyState(BOOK_ERROR, null, Modifier.padding(top = 64.dp), buttons)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun BookBody(state: BookDetailUiState, detail: ItemDetail, actions: BookDetailActions, modifier: Modifier) {
    val c = SbTheme.colors
    val view = bookProgressView(detail)
    val bookmarks = detail.bookmarks
    Box(modifier.fillMaxSize().background(c.bg).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        PullToRefreshBox(isRefreshing = state.refreshing, onRefresh = actions.onRefresh, modifier = Modifier.fillMaxSize()) {
            LazyColumn(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
                state.banner?.let { b -> item(key = "banner") { Box(Modifier.statusBarsPadding()) { SbBanner(b.text, kind = b.kind) } } }
                item(key = "hero") { Hero(detail) }
                item(key = "info") {
                    Column(Modifier.widthIn(max = 640.dp).fillMaxWidth().padding(horizontal = 16.dp).padding(top = 20.dp)) {
                        Info(detail, view, actions)
                        detail.description?.takeIf { it.isNotBlank() }?.let {
                            Description(it, state.descriptionExpanded, actions.onToggleDescription)
                        }
                    }
                }
                item(key = "tabs") {
                    Tabs(state.tab, bookmarks.size, actions.onTab, Modifier.widthIn(max = 640.dp).fillMaxWidth().padding(horizontal = 16.dp).padding(top = 22.dp))
                }
                if (!state.hasDetail) {
                    item(key = "loading-detail") { SbLoading(Modifier.widthIn(max = 640.dp)) }
                } else if (state.tab == BookTab.Chapters) {
                    if (detail.chapters.isEmpty()) {
                        item(key = "no-chapters") { Quiet(BOOK_NO_CHAPTERS) }
                    } else {
                        val sorted = detail.chapters.sortedBy { it.idx }
                        items(sorted.size, key = { "ch:${sorted[it].idx}" }) { i ->
                            val ch = sorted[i]
                            ChapterRow(
                                number = i + 1,
                                title = ch.title.ifBlank { "Chapter ${i + 1}" },
                                length = formatDuration(ch.endMs - ch.startMs),
                                current = i == view.chapterIndex,
                                done = i < view.chapterIndex,
                                onClick = { actions.onPlayAt(ch.startMs) },
                            )
                        }
                    }
                } else if (bookmarks.isEmpty()) {
                    item(key = "no-bookmarks") { Quiet(BOOK_NO_BOOKMARKS) }
                } else {
                    items(bookmarks, key = { "bm:${it.id}" }) { b ->
                        BookmarkRow(b, bookmarkWhere(b, detail.chapters, state.nowMs), { actions.onPlayAt(b.positionMs) }, { actions.onDeleteBookmark(b) })
                    }
                }
                val files = bookFilesLine(detail)
                if (files.isNotEmpty()) {
                    item(key = "files") {
                        Column(Modifier.widthIn(max = 640.dp).fillMaxWidth().padding(horizontal = 16.dp).padding(top = 24.dp, bottom = 32.dp)) {
                            Text("Files", color = c.text, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                            Text(files, color = c.muted, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp))
                        }
                    }
                } else {
                    item(key = "end") { Box(Modifier.height(32.dp)) }
                }
            }
        }
        BackButton(actions.onBack, Modifier.align(Alignment.TopStart))
        PinToHomeMoreButton(Pin.book(detail.id), detail.title, Modifier.align(Alignment.TopEnd).statusBarsPadding().padding(4.dp))
    }
}

@Composable
private fun BackButton(onBack: () -> Unit, modifier: Modifier) {
    Box(
        modifier
            .statusBarsPadding()
            .padding(4.dp)
            .size(48.dp)
            .clip(CircleShape)
            .clickable(role = Role.Button, onClick = onBack)
            .semantics { contentDescription = "Back" },
        contentAlignment = Alignment.Center,
    ) { SbIconView(SbIcon.Back, SbTheme.colors.text) }
}

@Composable
private fun Hero(detail: ItemDetail) {
    val c = SbTheme.colors
    val top = lerp(c.bg, coverColors(detail.title).bg, 0.55f)
    Box(
        Modifier.fillMaxWidth().background(Brush.verticalGradient(listOf(top, c.bg))),
        contentAlignment = Alignment.TopCenter,
    ) {
        SbCover(
            detail.id,
            detail.coverHash,
            detail.title,
            CoverSize.Full,
            Modifier
                .statusBarsPadding()
                .padding(top = 56.dp, bottom = 24.dp)
                .width(220.dp)
                .shadow(16.dp, RoundedCornerShape(SbTheme.shape.coverRadiusDp.dp)),
        )
    }
}

@Composable
private fun Info(detail: ItemDetail, view: BookProgressView, actions: BookDetailActions) {
    val c = SbTheme.colors
    Text(detail.title, color = c.text, fontSize = 24.sp, fontWeight = FontWeight.Bold, lineHeight = 30.sp)
    bookByline(detail).takeIf { it.isNotEmpty() }?.let {
        Text(it, color = c.text2, fontSize = 14.sp, modifier = Modifier.padding(top = 6.dp))
    }
    Text(bookMeta(detail), color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(top = 4.dp))
    bookSeriesLine(detail).takeIf { it.isNotEmpty() }?.let {
        Text(it, color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(top = 2.dp))
    }

    Column(Modifier.padding(top = 18.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(view.summary, color = c.muted, fontSize = 12.sp)
            Text(view.left, color = c.muted, fontSize = 12.sp)
        }
        if (view.started) SbProgressBar(view.percent / 100f, Modifier.padding(top = 6.dp), height = 4.dp)
    }

    Row(Modifier.fillMaxWidth().padding(top = 18.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        ActionButton(
            label = view.playLabel,
            icon = SbIcon.Play,
            primary = true,
            onClick = actions.onPlay,
            modifier = Modifier.weight(1f).testTag(BookDetailTags.PlayButton),
        )
        ActionButton(
            label = if (view.finished) "Mark as unfinished" else "Mark as finished",
            icon = SbIcon.Check,
            primary = false,
            onClick = actions.onToggleFinished,
            modifier = Modifier.weight(1f).testTag(BookDetailTags.FinishedButton),
        )
    }
    if (view.canMarkNotStarted) {
        var confirmReset by remember { mutableStateOf(false) }
        KitTextAction("Mark as not started", { confirmReset = true }, Modifier.padding(top = 8.dp).testTag(BookDetailTags.NotStartedButton))
        if (confirmReset) {
            KitConfirmDialog(
                "Mark as not started?",
                "\"${detail.title}\" goes back to the beginning on all your devices and leaves Continue listening. Your bookmarks are kept.",
                "Mark as not started",
                { confirmReset = false; actions.onMarkNotStarted() },
                { confirmReset = false },
                destructive = true,
            )
        }
    }
    // The web's block: "Download for offline · size", progress with Cancel, "Downloaded · size on this device" with Remove.
    BookDownloadBlock(
        itemId = detail.id,
        title = detail.title,
        sizeBytes = detail.files.sumOf { it.size },
        canDownload = detail.canDownload,
        modifier = Modifier.padding(top = 12.dp),
    )
    com.woodarddigital.soundbucket.shares.ShareClipAction(
        com.woodarddigital.soundbucket.shares.bookShareTarget(detail), Modifier.padding(top = 4.dp),
    )
    com.woodarddigital.soundbucket.nfc.NfcTagAction(com.woodarddigital.soundbucket.nfc.bookNfcTarget(detail), Modifier.padding(top = 4.dp))
}

@Composable
private fun ActionButton(label: String, icon: SbIcon, primary: Boolean, onClick: () -> Unit, modifier: Modifier) {
    val c = SbTheme.colors
    val shape = RoundedCornerShape(12.dp)
    val tint = if (primary) c.onAccent else c.text
    Row(
        modifier
            .heightIn(min = 48.dp)
            .clip(shape)
            .then(if (primary) Modifier.background(c.accent, shape) else Modifier.border(1.dp, c.borderStrong, shape))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
    ) {
        SbIconView(icon, tint, size = if (primary) 22.dp else 20.dp)
        Text(label, color = tint, fontSize = 14.sp, fontWeight = FontWeight.Bold, maxLines = 2, textAlign = TextAlign.Center, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
    }
}

@Composable
private fun Description(text: String, expanded: Boolean, onToggle: () -> Unit) {
    val c = SbTheme.colors
    Column(Modifier.padding(top = 18.dp)) {
        Text(
            text,
            color = c.text2,
            fontSize = 14.sp,
            lineHeight = 22.sp,
            maxLines = if (expanded) Int.MAX_VALUE else 4,
            overflow = TextOverflow.Ellipsis,
        )
        if (text.length > DESCRIPTION_CLAMP_CHARS) {
            Box(
                Modifier
                    .heightIn(min = 44.dp)
                    .clickable(role = Role.Button, onClick = onToggle)
                    .testTag(BookDetailTags.MoreLess),
                contentAlignment = Alignment.CenterStart,
            ) {
                Text(if (expanded) "Less" else "More", color = c.accentText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

@Composable
private fun Tabs(selected: BookTab, bookmarkCount: Int, onTab: (BookTab) -> Unit, modifier: Modifier) {
    val c = SbTheme.colors
    Box(modifier) {
        Box(Modifier.align(Alignment.BottomStart).fillMaxWidth().height(1.dp).background(c.border))
        Row {
            TabButton("Chapters", selected == BookTab.Chapters, BookDetailTags.ChaptersTab) { onTab(BookTab.Chapters) }
            TabButton(bookmarkTabLabel(bookmarkCount), selected == BookTab.Bookmarks, BookDetailTags.BookmarksTab) { onTab(BookTab.Bookmarks) }
        }
    }
}

@Composable
private fun TabButton(label: String, on: Boolean, tag: String, onClick: () -> Unit) {
    val c = SbTheme.colors
    val line = if (on) c.accent else Color.Transparent
    Box(
        Modifier
            .padding(end = 16.dp)
            .heightIn(min = 44.dp)
            .drawBehind { drawRect(line, Offset(0f, size.height - 2.dp.toPx()), Size(size.width, 2.dp.toPx())) }
            .clickable(role = Role.Tab, onClick = onClick)
            .semantics { selected = on }
            .testTag(tag),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, color = if (on) c.text else c.muted, fontSize = 14.sp, fontWeight = FontWeight.Bold)
    }
}

@Composable
private fun Quiet(text: String) {
    Text(
        text,
        color = SbTheme.colors.muted,
        fontSize = 14.sp,
        textAlign = TextAlign.Center,
        modifier = Modifier.widthIn(max = 640.dp).fillMaxWidth().padding(horizontal = 16.dp, vertical = 32.dp),
    )
}

@Composable
private fun ChapterRow(number: Int, title: String, length: String, current: Boolean, done: Boolean, onClick: () -> Unit) {
    val c = SbTheme.colors
    val color = when {
        current -> c.accentText
        done -> c.dim
        else -> c.text
    }
    Row(
        Modifier
            .widthIn(max = 640.dp)
            .fillMaxWidth()
            .background(if (current) c.surface2 else Color.Transparent)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { if (current) contentDescription = "$title, current chapter" }
            .heightIn(min = 48.dp)
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(number.toString(), color = c.muted, fontSize = 13.sp, textAlign = TextAlign.End, modifier = Modifier.width(28.dp))
        Text(title, color = color, fontSize = 14.sp, fontWeight = if (current) FontWeight.Bold else FontWeight.Medium, modifier = Modifier.weight(1f))
        Text(length, color = c.muted, fontSize = 12.sp)
    }
}

@Composable
private fun BookmarkRow(bookmark: Bookmark, where: String, onPlay: () -> Unit, onDelete: () -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier.widthIn(max = 640.dp).fillMaxWidth().heightIn(min = 56.dp).padding(start = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            Modifier.weight(1f).clickable(role = Role.Button, onClick = onPlay).padding(vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            SbIconView(SbIcon.Bookmark, c.accentText, size = 18.dp)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(bookmark.note.ifBlank { "Bookmark" }, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(where, color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Box(
            Modifier
                .size(48.dp)
                .clickable(role = Role.Button, onClick = onDelete)
                .semantics { contentDescription = "Delete bookmark" },
            contentAlignment = Alignment.Center,
        ) { SbIconView(SbIcon.Trash, c.muted, size = 18.dp) }
    }
}
