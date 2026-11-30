package com.woodarddigital.soundbucket.requests

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalInspectionMode
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil3.compose.AsyncImage
import com.woodarddigital.soundbucket.common.KitConfirmDialog
import com.woodarddigital.soundbucket.common.KitPill
import com.woodarddigital.soundbucket.common.KitTextAction
import com.woodarddigital.soundbucket.core.designsystem.LocalSbLoadCovers
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.SbChip
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.coverColors
import com.woodarddigital.soundbucket.core.model.MusicRequestView
import com.woodarddigital.soundbucket.core.model.RequestSearchResult
import com.woodarddigital.soundbucket.core.model.RequestStatus
import com.woodarddigital.soundbucket.core.network.PLACEHOLDER_HOST

object RequestTags {
    const val NewButton = "requests_new"
    const val Empty = "requests_empty"
    const val Search = "requests_search"
    const val ConfirmButton = "requests_confirm"
    fun card(id: String) = "request_card_$id"
    fun action(id: String, name: String) = "request_${name}_$id"
    fun result(mbid: String) = "request_result_$mbid"
}

/** A request's cover: the lettered tile always, the picture on top when it loads. The path is the server's proxied one. */
@Composable
fun RequestCover(path: String?, title: String, modifier: Modifier = Modifier) {
    val colors = remember(title) { coverColors(title) }
    var loaded by remember(path) { mutableStateOf(false) }
    BoxWithConstraints(modifier.aspectRatio(1f).clip(RoundedCornerShape(SbTheme.shape.coverRadiusDp.dp)).background(colors.bg)) {
        if (!loaded) {
            Box(Modifier.fillMaxSize().padding(maxWidth * 0.08f), contentAlignment = Alignment.BottomStart) {
                Text(title, color = colors.fg, fontFamily = FontFamily.Serif, fontWeight = FontWeight.SemiBold, fontSize = (this@BoxWithConstraints.maxWidth.value * 0.12f).coerceIn(8f, 34f).sp, overflow = TextOverflow.Clip)
            }
        }
        if (path != null && path.startsWith("/") && LocalSbLoadCovers.current && !LocalInspectionMode.current) {
            AsyncImage(model = "https://$PLACEHOLDER_HOST$path", contentDescription = null, modifier = Modifier.fillMaxSize(), contentScale = ContentScale.Crop, onSuccess = { loaded = true })
        }
    }
}

@Composable
private fun StatusPill(status: String) = KitPill(chipLabel(status), danger = isProblem(status), accent = status == RequestStatus.AVAILABLE)

class MyRequestsActions(
    val onBack: () -> Unit = {},
    val onNew: () -> Unit = {},
    val onOpenAlbum: (String) -> Unit = {},
    val onCancel: (String) -> Unit = {},
    val onMore: () -> Unit = {},
    val onRetry: () -> Unit = {},
    val onMessageShown: () -> Unit = {},
    val onDelete: (String) -> Unit = {},
)

@Composable
fun MyRequestsScreen(onBack: () -> Unit, onNew: () -> Unit, onOpenAlbum: (String) -> Unit, vm: MyRequestsViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    MyRequestsContent(state, MyRequestsActions(onBack, onNew, onOpenAlbum, vm::cancel, vm::loadMore, vm::load, vm::messageShown, vm::delete))
}

@Composable
fun MyRequestsContent(state: MyRequestsUiState, actions: MyRequestsActions, modifier: Modifier = Modifier) {
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.message) {
        state.message?.let { snackbar.showSnackbar(it); actions.onMessageShown() }
    }
    var deleting by remember { mutableStateOf<MusicRequestView?>(null) }
    SbScreenScaffold("My requests", modifier, onBack = actions.onBack, onRefresh = actions.onRetry) {
        when {
            state.loading -> SbLoading()
            state.error != null && state.rows.isEmpty() -> SbErrorState(state.error, actions.onRetry)
            state.unavailable -> SbEmptyState("Album requests aren't available right now.")
            else -> LazyColumn(Modifier.fillMaxSize(), contentPadding = androidx.compose.foundation.layout.PaddingValues(bottom = 32.dp)) {
                if (state.config?.canRequest == true) {
                    item("new") { SbPrimaryButton("Request an album", actions.onNew, Modifier.padding(SbDimens.screenPadding).testTag(RequestTags.NewButton)) }
                }
                if (state.rows.isEmpty()) {
                    item("empty") { SbEmptyState("You haven't asked for any albums yet.", modifier = Modifier.testTag(RequestTags.Empty)) }
                }
                items(state.rows, key = { it.id }) { r -> RequestCard(r, state.busyId == r.id, state.config?.canApprove == true, actions) { deleting = r } }
                if (state.nextCursor != null) {
                    item("more") { SbSecondaryButton("Show more", actions.onMore, Modifier.padding(SbDimens.screenPadding), enabled = !state.loadingMore) }
                }
            }
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
        deleting?.let { r -> DeleteRequestDialog(r, { actions.onDelete(r.id); deleting = null }, { deleting = null }) }
    }
}

@Composable
private fun RequestCard(r: MusicRequestView, busy: Boolean, approver: Boolean, actions: MyRequestsActions, onDelete: () -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding, vertical = 8.dp).testTag(RequestTags.card(r.id)),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        RequestCover(r.cover, r.title, Modifier.size(64.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(r.title, color = c.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 2)
            Text(metaLine(r.artist, r.year, r.type), color = c.muted, fontSize = 13.sp, maxLines = 1)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                StatusPill(r.status)
                Text(statusLine(r), color = if (isProblem(r.status)) c.dangerText else c.text2, fontSize = 12.sp, modifier = Modifier.weight(1f))
            }
            if (!r.mine) Text("You're following this request.", color = c.muted, fontSize = 12.sp)
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                if (r.status == RequestStatus.AVAILABLE && r.itemId != null) {
                    KitTextAction("Open album", { actions.onOpenAlbum(r.itemId!!) }, Modifier.testTag(RequestTags.action(r.id, "open")))
                }
                if (r.status == RequestStatus.PENDING && r.mine) {
                    KitTextAction("Cancel request", { actions.onCancel(r.id) }, Modifier.testTag(RequestTags.action(r.id, "cancel")), danger = true, enabled = !busy)
                }
                if (canDelete(r, approver)) {
                    KitTextAction("Delete", onDelete, Modifier.testTag(RequestTags.action(r.id, "delete")), danger = true, enabled = !busy)
                }
            }
        }
    }
}

class NewRequestActions(
    val onBack: () -> Unit = {},
    val onQuery: (String) -> Unit = {},
    val onAsk: (RequestSearchResult?) -> Unit = {},
    val onConfirm: () -> Unit = {},
    val onOpenAlbum: (String) -> Unit = {},
    val onOpenRequests: () -> Unit = {},
    val onMessageShown: () -> Unit = {},
)

@Composable
fun NewRequestScreen(onBack: () -> Unit, onOpenAlbum: (String) -> Unit, onOpenRequests: () -> Unit, vm: NewRequestViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    NewRequestContent(state, NewRequestActions(onBack, vm::setQuery, vm::ask, vm::confirm, onOpenAlbum, onOpenRequests, vm::messageShown))
}

@Composable
fun NewRequestContent(state: NewRequestUiState, actions: NewRequestActions, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.message) {
        state.message?.let { snackbar.showSnackbar(it); actions.onMessageShown() }
    }
    SbScreenScaffold("Request an album", modifier, onBack = actions.onBack) {
        Column(Modifier.fillMaxSize()) {
            Box(Modifier.padding(SbDimens.screenPadding)) {
                SbTextField("Album or artist", state.query, actions.onQuery, Modifier.testTag(RequestTags.Search), placeholder = "Album or artist")
            }
            when {
                state.configKnown && !state.canRequest -> SbEmptyState("Album requests aren't available for your account.")
                state.offline -> SbEmptyState("You're offline. Requests need a connection.")
                state.error != null -> SbBanner(state.error, kind = SbBannerKind.Error)
                state.tooShort -> SbEmptyState("Request an album", "Can't find an album in your library? Search for it here and ask for it.")
                state.searching && state.results == null -> SbLoading()
                state.results?.isEmpty() == true -> SbEmptyState("No albums found for \"${state.query.trim()}\".")
                else -> LazyColumn(Modifier.fillMaxSize(), contentPadding = androidx.compose.foundation.layout.PaddingValues(bottom = 32.dp)) {
                    items(state.results.orEmpty(), key = { it.mbid }) { r -> ResultRow(r, state, actions) }
                }
            }
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
        state.confirm?.let { target ->
            val ask = state.needsApproval
            val none = state.remaining == 0
            KitConfirmDialog(
                if (ask) "Ask for this album?" else "Request this album?",
                "Ask for ${target.title} by ${target.artist}? It usually takes minutes to hours. " +
                    if (ask) "Your admin approves requests first." else "It will be fetched automatically.",
                if (ask) "Ask for it" else "Request", actions.onConfirm, { actions.onAsk(null) }, dismissLabel = "Not now",
                confirmEnabled = !state.creating && !none,
            ) {
                state.remaining?.let { Text("$it requests left today.", color = c.muted, fontSize = 12.sp) }
            }
        }
    }
}

@Composable
private fun ResultRow(r: RequestSearchResult, state: NewRequestUiState, actions: NewRequestActions) {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding, vertical = 8.dp).testTag(RequestTags.result(r.mbid)),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        RequestCover(r.cover, r.title, Modifier.size(56.dp))
        Column(Modifier.weight(1f)) {
            Text(r.title, color = c.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 2)
            Text(metaLine(r.artist, r.year, r.type, r.secondaryTypes), color = c.muted, fontSize = 13.sp, maxLines = 1)
        }
        when {
            r.inLibrary != null -> SbChip("In your library", true, { actions.onOpenAlbum(r.inLibrary!!) })
            r.request != null -> SbChip("Requested · ${chipLabel(r.request!!.status)}", true, actions.onOpenRequests)
            else -> SbChip(if (state.needsApproval) "Ask for it" else "Request", false, { actions.onAsk(r) })
        }
    }
}

class QueueActionsUi(
    val onBack: () -> Unit = {},
    val onTab: (QueueTab) -> Unit = {},
    val onApprove: (String) -> Unit = {},
    val onReject: (String, String?) -> Unit = { _, _ -> },
    val onRetry: (String) -> Unit = {},
    val onCancel: (String) -> Unit = {},
    val onMore: () -> Unit = {},
    val onReload: () -> Unit = {},
    val onMessageShown: () -> Unit = {},
    val onDelete: (String) -> Unit = {},
)

@Composable
fun AdminRequestsScreen(onBack: () -> Unit, vm: AdminRequestsViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    QueueContent(state, QueueActionsUi(onBack, vm::selectTab, vm::approve, vm::reject, vm::retry, vm::cancel, vm::loadMore, { vm.load() }, vm::messageShown, vm::delete))
}

@Composable
fun QueueContent(state: QueueUiState, actions: QueueActionsUi, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.message) {
        state.message?.let { snackbar.showSnackbar(it); actions.onMessageShown() }
    }
    var rejecting by remember { mutableStateOf<MusicRequestView?>(null) }
    var cancelling by remember { mutableStateOf<MusicRequestView?>(null) }
    var deleting by remember { mutableStateOf<MusicRequestView?>(null) }
    var reason by remember { mutableStateOf("") }
    SbScreenScaffold("Requests", modifier, onBack = actions.onBack, onRefresh = actions.onReload) {
        Column(Modifier.fillMaxSize()) {
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                QueueTab.entries.forEach { t -> SbChip(t.label, state.tab == t, { actions.onTab(t) }, Modifier.testTag("queue_tab_${t.name}")) }
            }
            when {
                state.unavailable -> SbEmptyState("Album requests aren't available right now.")
                !state.canApprove -> SbEmptyState("Only approvers can open this queue.")
                state.loading -> SbLoading()
                state.error != null && state.rows.isEmpty() -> SbErrorState(state.error, actions.onReload)
                state.rows.isEmpty() -> SbEmptyState("Nothing here.")
                else -> LazyColumn(Modifier.fillMaxSize(), contentPadding = androidx.compose.foundation.layout.PaddingValues(bottom = 32.dp)) {
                    items(state.rows, key = { it.id }) { r ->
                        val acts = queueActions(r.status)
                        Column(Modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding, vertical = 8.dp).testTag(RequestTags.card(r.id))) {
                            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                RequestCover(r.cover, r.title, Modifier.size(56.dp))
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                    Text(r.title, color = c.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 2)
                                    Text(metaLine(r.artist, r.year, r.type), color = c.muted, fontSize = 13.sp, maxLines = 1)
                                    Text(listOfNotNull(r.requester?.username?.let { "by $it" }, statusLine(r)).joinToString(" · "), color = if (isProblem(r.status)) c.dangerText else c.text2, fontSize = 12.sp)
                                    r.error?.takeIf { it.isNotBlank() }?.let { Text(it, color = c.dangerText, fontSize = 12.sp) }
                                }
                                StatusPill(r.status)
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                                val busy = state.busyId == r.id
                                if (acts.approve) KitTextAction("Approve", { actions.onApprove(r.id) }, Modifier.testTag(RequestTags.action(r.id, "approve")), enabled = !busy)
                                if (acts.reject) KitTextAction("Reject", { rejecting = r; reason = "" }, Modifier.testTag(RequestTags.action(r.id, "reject")), danger = true, enabled = !busy)
                                if (acts.retry) KitTextAction("Try again", { actions.onRetry(r.id) }, Modifier.testTag(RequestTags.action(r.id, "retry")), enabled = !busy)
                                if (acts.cancel) KitTextAction("Cancel", { if (r.status == RequestStatus.PENDING) actions.onCancel(r.id) else cancelling = r }, Modifier.testTag(RequestTags.action(r.id, "cancel")), danger = true, enabled = !busy)
                                KitTextAction("Delete", { deleting = r }, Modifier.testTag(RequestTags.action(r.id, "delete")), danger = true, enabled = !busy)
                            }
                        }
                    }
                    if (state.hasMore) item("more") { SbSecondaryButton("Show more", actions.onMore, Modifier.padding(SbDimens.screenPadding), enabled = !state.loadingMore) }
                }
            }
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
        rejecting?.let { r ->
            KitConfirmDialog("Reject this request?", "${r.title} by ${r.artist}. You can say why (they will see it).", "Reject", { actions.onReject(r.id, reason.ifBlank { null }); rejecting = null }, { rejecting = null }, destructive = true) {
                SbTextField("Reason (optional)", reason, { reason = it.take(200) })
            }
        }
        cancelling?.let { r ->
            KitConfirmDialog("Cancel this request?", "SoundBucket stops following it. Anything Lidarr already downloaded stays.", "Cancel request", { actions.onCancel(r.id); cancelling = null }, { cancelling = null }, dismissLabel = "Keep it", destructive = true)
        }
        deleting?.let { r -> DeleteRequestDialog(r, { actions.onDelete(r.id); deleting = null }, { deleting = null }) }
    }
}

@Composable
private fun DeleteRequestDialog(r: MusicRequestView, onConfirm: () -> Unit, onDismiss: () -> Unit) =
    KitConfirmDialog("Delete this request?", deleteConfirmText(r), "Delete request", onConfirm, onDismiss, dismissLabel = "Keep it", destructive = true)
