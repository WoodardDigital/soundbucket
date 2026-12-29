package com.woodarddigital.soundbucket.sermons

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.books.BookDetailPhase
import com.woodarddigital.soundbucket.books.BookFailure
import com.woodarddigital.soundbucket.core.data.SermonDetailData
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
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.downloads.BookDownloadBlock
import com.woodarddigital.soundbucket.home.rememberScreenSnackbar
import com.woodarddigital.soundbucket.player.LocalPlayerUi

/** Test tags on Sermon detail, for UI tests. */
object SermonDetailTags {
    const val PlayButton = "sermon_play"
    const val PlayedButton = "sermon_played_toggle"
    const val Title = "sermon_title"
    const val Preacher = "sermon_preacher"
    const val Series = "sermon_series"
    const val Date = "sermon_date"
}

data class SermonDetailActions(
    val onBack: () -> Unit = {},
    val onRefresh: () -> Unit = {},
    val onRetry: () -> Unit = {},
    val onPlay: () -> Unit = {},
    val onTogglePlayed: () -> Unit = {},
) {
    companion object {
        val None = SermonDetailActions()
    }
}

@Composable
fun SermonDetailScreen(onBack: () -> Unit, vm: SermonDetailViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    val stub = rememberScreenSnackbar()
    val player = LocalPlayerUi.current
    LaunchedEffect(vm) {
        vm.messages.collect { message ->
            stub.host.currentSnackbarData?.dismiss()
            stub.host.showSnackbar(message.text)
        }
    }
    Box(Modifier.fillMaxSize()) {
        SermonDetailContent(
            state,
            SermonDetailActions(
                onBack = onBack,
                onRefresh = vm::refresh,
                onRetry = vm::refresh,
                // Sermons play through the book machinery with the sermon's own id.
                onPlay = { player.playBook(vm.sermonId) },
                onTogglePlayed = vm::togglePlayed,
            ),
        )
        SnackbarHost(stub.host, Modifier.align(Alignment.BottomCenter))
    }
}

/** Sermon detail drawn from [state] alone. */
@Composable
fun SermonDetailContent(state: SermonDetailUiState, actions: SermonDetailActions = SermonDetailActions.None, modifier: Modifier = Modifier) {
    val data = state.data
    when {
        state.phase == BookDetailPhase.Loading || (state.phase == BookDetailPhase.Content && data == null) ->
            SbScreenScaffold(SERMON_DETAIL_TITLE, modifier, onBack = actions.onBack) { SbLoading(Modifier.padding(top = 96.dp)) }
        state.phase == BookDetailPhase.Failure -> SbScreenScaffold(SERMON_DETAIL_TITLE, modifier, onBack = actions.onBack) {
            FailureView(state.failure ?: BookFailure.Error, actions)
        }
        data != null -> Body(state, data, actions, modifier)
    }
}

@Composable
private fun FailureView(failure: BookFailure, actions: SermonDetailActions) {
    val buttons: @Composable () -> Unit = {
        Column(Modifier.widthIn(max = 260.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (failure == BookFailure.Error) SbSecondaryButton("Try again", actions.onRetry)
            SbSecondaryButton("Go back", actions.onBack)
        }
    }
    when (failure) {
        BookFailure.Offline -> SbEmptyState(SERMON_OFFLINE_TITLE, SERMON_OFFLINE_BODY, Modifier.padding(top = 64.dp), buttons)
        BookFailure.NotFound -> SbEmptyState(SERMON_NOT_FOUND, null, Modifier.padding(top = 64.dp), buttons)
        BookFailure.Error -> SbEmptyState(SERMON_ERROR, null, Modifier.padding(top = 64.dp), buttons)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Body(state: SermonDetailUiState, data: SermonDetailData, actions: SermonDetailActions, modifier: Modifier) {
    val c = SbTheme.colors
    val sermon = data.sermon
    val view = sermonProgressView(sermon.durationMs, sermon.progress)
    Box(modifier.fillMaxSize().background(c.bg).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) {
        PullToRefreshBox(isRefreshing = state.refreshing, onRefresh = actions.onRefresh, modifier = Modifier.fillMaxSize()) {
            LazyColumn(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
                state.banner?.let { b -> item(key = "banner") { Box(Modifier.statusBarsPadding()) { SbBanner(b.text, kind = b.kind) } } }
                item(key = "hero") { Hero(sermon.id, sermon.coverKey, sermon.title) }
                item(key = "info") {
                    Column(Modifier.widthIn(max = 640.dp).fillMaxWidth().padding(horizontal = 16.dp).padding(top = 20.dp, bottom = 32.dp)) {
                        Info(data, view, actions)
                    }
                }
            }
        }
        Box(
            Modifier
                .align(Alignment.TopStart)
                .statusBarsPadding()
                .padding(4.dp)
                .size(48.dp)
                .clip(CircleShape)
                .clickable(role = Role.Button, onClick = actions.onBack)
                .semantics { contentDescription = "Back" },
            contentAlignment = Alignment.Center,
        ) { SbIconView(SbIcon.Back, c.text) }
    }
}

@Composable
private fun Hero(id: String, coverHash: String?, title: String) {
    val c = SbTheme.colors
    val top = lerp(c.bg, coverColors(title).bg, 0.55f)
    Box(Modifier.fillMaxWidth().background(Brush.verticalGradient(listOf(top, c.bg))), contentAlignment = Alignment.TopCenter) {
        SbCover(
            id,
            coverHash,
            title,
            CoverSize.Full,
            Modifier
                .statusBarsPadding()
                .padding(top = 56.dp, bottom = 24.dp)
                .width(200.dp)
                .shadow(16.dp, RoundedCornerShape(SbTheme.shape.coverRadiusDp.dp)),
        )
    }
}

@Composable
private fun Info(data: SermonDetailData, view: SermonProgressView, actions: SermonDetailActions) {
    val c = SbTheme.colors
    val sermon = data.sermon
    Text(sermon.title, color = c.text, fontSize = 24.sp, fontWeight = FontWeight.Bold, lineHeight = 30.sp, modifier = Modifier.testTag(SermonDetailTags.Title))
    sermon.preacher?.name?.takeIf { it.isNotBlank() }?.let {
        Text(it, color = c.text2, fontSize = 14.sp, modifier = Modifier.padding(top = 6.dp).testTag(SermonDetailTags.Preacher))
    }
    seriesText(sermon.series)?.let {
        Text(it, color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(top = 4.dp).testTag(SermonDetailTags.Series))
    }
    sermonMeta(sermon.preachedOn, sermon.durationMs).takeIf { it.isNotEmpty() }?.let {
        Text(it, color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(top = 2.dp).testTag(SermonDetailTags.Date))
    }

    Column(Modifier.padding(top = 18.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(view.summary, color = c.muted, fontSize = 12.sp)
            Text(view.left, color = c.muted, fontSize = 12.sp)
        }
        if (view.started) SbProgressBar(view.percent / 100f, Modifier.padding(top = 6.dp).testTag(SermonsTags.Progress), height = 4.dp)
    }

    Row(Modifier.fillMaxWidth().padding(top = 18.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        ActionButton(view.playLabel, SbIcon.Play, primary = true, onClick = actions.onPlay, modifier = Modifier.weight(1f).testTag(SermonDetailTags.PlayButton))
        ActionButton(view.toggleLabel, SbIcon.Check, primary = false, onClick = actions.onTogglePlayed, modifier = Modifier.weight(1f).testTag(SermonDetailTags.PlayedButton))
    }
    // The download block needs the files, so it waits for the full record; the book machinery downloads it by id.
    if (data.hasDetail) {
        BookDownloadBlock(
            itemId = sermon.id,
            title = sermon.title,
            sizeBytes = data.sizeBytes,
            canDownload = sermon.canDownload,
            modifier = Modifier.padding(top = 12.dp),
        )
    }
    sermon.durationMs?.takeIf { it > 0 }?.let { duration ->
        com.woodarddigital.soundbucket.shares.ShareClipAction(
            com.woodarddigital.soundbucket.shares.ShareTarget(
                com.woodarddigital.soundbucket.shares.ShareKind.Sermon, sermon.id, sermon.title,
                sermon.preacher?.name.orEmpty(), duration, sermon.id, sermon.coverKey,
            ),
            Modifier.padding(top = 4.dp),
        )
    }
    com.woodarddigital.soundbucket.nfc.NfcTagAction(
        com.woodarddigital.soundbucket.nfc.NfcTarget(
            com.woodarddigital.soundbucket.nfc.TagKind.Sermon, sermon.id, sermon.title, sermon.preacher?.name.orEmpty(), sermon.id, sermon.coverKey,
        ),
        Modifier.padding(top = 4.dp),
    )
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
