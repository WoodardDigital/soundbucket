package com.woodarddigital.soundbucket.shares

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.common.KitConfirmDialog
import com.woodarddigital.soundbucket.common.KitPill
import com.woodarddigital.soundbucket.common.KitTextAction
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatClock
import com.woodarddigital.soundbucket.core.designsystem.timeAgo
import com.woodarddigital.soundbucket.core.model.AdminShareOut
import com.woodarddigital.soundbucket.core.model.ShareKinds
import com.woodarddigital.soundbucket.core.model.ShareOut
import com.woodarddigital.soundbucket.core.model.ShareStates

object ShareListTags {
    fun row(id: String) = "share_row_$id"
    fun copy(id: String) = "share_row_copy_$id"
    fun share(id: String) = "share_row_share_$id"
    fun revoke(id: String) = "share_row_revoke_$id"
    const val Confirm = "share_revoke_confirm"
}

/** One link in a list: what it is, the range, when it ends, and the actions. [owner] is the admin list's "by whom". */
@Composable
private fun ShareRow(
    id: String, kind: String, title: String, subtitle: String?, startMs: Long, endMs: Long, createdAt: Long, expiresAt: Long,
    plays: Int, state: String, url: String, owner: String?, busy: Boolean, onRevoke: () -> Unit, canCopy: Boolean = true, trackCount: Int? = null,
) {
    val c = SbTheme.colors
    val context = LocalContext.current
    val copy = rememberCopyLink()
    var confirm by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp).testTag(ShareListTags.row(id)), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(title, color = c.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, modifier = Modifier.weight(1f))
            KitPill(ShareText.kindLabel(kind))
        }
        // A playlist's subtitle is its song count, which the detail line already says.
        if (kind != ShareKinds.PLAYLIST && !subtitle.isNullOrBlank()) Text(subtitle, color = c.text2, fontSize = 13.sp, maxLines = 1)
        Text(ShareText.detail(kind, startMs, endMs, trackCount, subtitle, ::formatClock), color = c.muted, fontSize = 12.sp)
        val now = System.currentTimeMillis()
        Text(
            listOfNotNull(owner, "Shared ${timeAgo(createdAt, now)}", ShareText.expires(expiresAt, now), ShareText.plays(plays)).joinToString(" · "),
            color = c.muted, fontSize = 12.sp,
        )
        if (state == ShareStates.PREPARING) Text("Still being prepared", color = c.muted, fontSize = 12.sp)
        Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            if (canCopy) {
                KitTextAction("Copy", { copy(url) }, Modifier.testTag(ShareListTags.copy(id)))
                KitTextAction("Share", { context.startShareChooser(url, title) }, Modifier.testTag(ShareListTags.share(id)))
            }
            KitTextAction("Revoke", { confirm = true }, Modifier.testTag(ShareListTags.revoke(id)), danger = true, enabled = !busy)
        }
    }
    if (confirm) {
        KitConfirmDialog(
            "Revoke this link?",
            "The link to \"$title\" stops working at once for anyone who has it. This can't be undone.",
            "Revoke", { confirm = false; onRevoke() }, { confirm = false }, destructive = true,
        )
    }
}

@Composable
fun MySharesScreen(onBack: () -> Unit, vm: MySharesViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    MySharesContent(state, onBack, vm::load, vm::revoke, vm::messageShown)
}

@Composable
fun MySharesContent(
    state: MySharesState,
    onBack: () -> Unit,
    onRetry: () -> Unit,
    onRevoke: (String) -> Unit,
    onMessageShown: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.message) {
        state.message?.let {
            snackbar.showSnackbar(it)
            onMessageShown()
        }
    }
    SbScreenScaffold("My shares", modifier, onBack = onBack, onRefresh = onRetry, refreshing = state.loading && state.shares.isNotEmpty()) {
        when {
            state.loading && state.shares.isEmpty() -> SbLoading()
            state.error != null -> SbErrorState(state.error, onRetry)
            else -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp)) {
                if (state.offline) SbBanner(ShareText.Offline, kind = SbBannerKind.Offline)
                if (!state.enabled) SbBanner(ShareText.Disabled)
                Text(
                    "Anyone with a link can listen to that clip or playlist. Links stop working after ${state.ttlDays} days.",
                    color = SbTheme.colors.muted, fontSize = 13.sp, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                )
                if (state.shares.isEmpty()) SbEmptyState("No shared links", ShareText.Empty)
                state.shares.forEach { s ->
                    ShareRow(s.id, s.kind, s.title, s.subtitle, s.startMs, s.endMs, s.createdAt, s.expiresAt, s.playCount, s.state, s.url, null, s.id in state.revoking, { onRevoke(s.id) }, trackCount = s.trackCount)
                }
            }
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
    }
}

/** The Admin → Shares tab. */
@Composable
fun AdminSharesTab(vm: AdminSharesViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    AdminSharesContent(state, vm::load, vm::loadMore, vm::revoke, vm::messageShown)
}

@Composable
fun AdminSharesContent(state: AdminSharesState, onRetry: () -> Unit, onMore: () -> Unit, onRevoke: (String) -> Unit, onMessageShown: () -> Unit) {
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.message) {
        state.message?.let {
            snackbar.showSnackbar(it)
            onMessageShown()
        }
    }
    androidx.compose.foundation.layout.Box(Modifier.fillMaxSize()) {
    when {
        state.loading && state.shares.isEmpty() -> SbLoading()
        state.error != null && state.shares.isEmpty() -> SbErrorState(state.error, onRetry)
        else -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp)) {
            if (state.shares.isEmpty()) SbEmptyState("No shared links", ShareText.EmptyAdmin)
            state.shares.forEach { s: AdminShareOut ->
                ShareRow(
                    s.id, s.kind, s.title, s.subtitle, s.startMs, s.endMs, s.createdAt, s.expiresAt, s.playCount, s.state, s.url,
                    s.username.ifBlank { null }, s.id in state.revoking, { onRevoke(s.id) }, trackCount = s.trackCount,
                )
            }
            if (state.nextCursor != null) SbSecondaryButton("Load more", onMore, Modifier.padding(16.dp), enabled = !state.loadingMore)
        }
    }
    SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
    }
}
