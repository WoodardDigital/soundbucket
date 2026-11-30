package com.woodarddigital.soundbucket.library

import com.woodarddigital.soundbucket.requests.RequestsBadgeViewModel
import com.woodarddigital.soundbucket.requests.requestsReadyText
import androidx.compose.foundation.layout.Arrangement

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.common.KitFact
import com.woodarddigital.soundbucket.common.KitLinkRow
import com.woodarddigital.soundbucket.common.KitPill
import com.woodarddigital.soundbucket.common.KitSection
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.core.model.StorageSummary

object LibraryTags {
    const val Downloads = "library_downloads"
    const val Playlists = "library_playlists"
    const val MyRequests = "library_my_requests"
    const val ApproverRequests = "library_approver_requests"
    const val Drive = "library_drive"
    const val Upload = "library_upload"
    const val Account = "library_account"
    const val SignOut = "library_sign_out"
    const val RolePill = "library_role"
}

/** What the Library screen can do. */
class LibraryActions(
    val onDownloads: () -> Unit = {},
    val onPlaylists: () -> Unit = {},
    val onMyRequests: () -> Unit = {},
    val onApproverRequests: () -> Unit = {},
    val onDrive: () -> Unit = {},
    val onUpload: () -> Unit = {},
    val onAccount: () -> Unit = {},
    val onSignOut: () -> Unit = {},
    val onRefresh: () -> Unit = {},
)

@Composable
fun LibraryScreen(
    actions: LibraryActions,
    vm: LibraryViewModel = hiltViewModel(),
    requestsVm: RequestsBadgeViewModel = hiltViewModel(),
) {
    val base by vm.state.collectAsStateWithLifecycle()
    val badge by requestsVm.badge.collectAsStateWithLifecycle()
    androidx.lifecycle.compose.LifecycleResumeEffect(requestsVm) { requestsVm.refresh(); onPauseOrDispose {} }
    val state = base.copy(readyRequests = badge?.ready ?: 0)
    // Back from the browser after connecting Google Drive: open the Drive screen, which shows the result.
    LaunchedEffect(state.driveReturn) {
        if (state.driveReturn != null) actions.onDrive()
    }
    val withRefresh = remember(vm, actions) {
        LibraryActions(
            actions.onDownloads, actions.onPlaylists, actions.onMyRequests, actions.onApproverRequests, actions.onDrive,
            actions.onUpload, actions.onAccount, actions.onSignOut, vm::refresh,
        )
    }
    LibraryContent(state, withRefresh)
}

@Composable
fun LibraryContent(state: LibraryUiState, actions: LibraryActions, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    SbScreenScaffold("Library", modifier) {
        if (!state.loaded) {
            SbLoading()
            return@SbScreenScaffold
        }
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp)) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                KitPill(state.role.label, Modifier.testTag(LibraryTags.RolePill), accent = true)
                Text(state.role.note, color = c.muted, fontSize = 12.sp, modifier = Modifier.weight(1f))
            }
            if (state.offline) SbBanner("Offline. Storage and requests need a connection.", kind = SbBannerKind.Offline)

            KitLinkRow(
                "Downloads", "${formatBytes(state.downloadedBytes)} on this phone", actions.onDownloads,
                trailing = { Chevron() }, tag = LibraryTags.Downloads,
            )
            KitLinkRow("Playlists", "Your playlists and smart playlists", actions.onPlaylists, trailing = { Chevron() }, tag = LibraryTags.Playlists)
            if (state.showMyRequests) {
                KitLinkRow(
                    "My requests", "Ask for albums and follow them", actions.onMyRequests,
                    trailing = { if (state.readyRequests > 0) KitPill(requestsReadyText(state.readyRequests), accent = true) else Chevron() },
                    tag = LibraryTags.MyRequests,
                )
            }
            if (state.showApproverRequests) {
                KitLinkRow(
                    "Requests", "Approve and follow album requests", actions.onApproverRequests,
                    trailing = { if (state.pendingApprovals > 0) KitPill("${state.pendingApprovals}", accent = true) else Chevron() },
                    tag = LibraryTags.ApproverRequests,
                )
            }
            if (state.showDrive) {
                KitLinkRow("Google Drive", "Connect Drive folders as libraries", actions.onDrive, trailing = { Chevron() }, tag = LibraryTags.Drive)
            }
            when (val row = state.uploadRow) {
                UploadRow.Hidden -> Unit
                UploadRow.On -> KitLinkRow("Upload", "Add audiobooks and music", actions.onUpload, trailing = { Chevron() }, tag = LibraryTags.Upload)
                is UploadRow.Off -> KitLinkRow("Upload", row.reason, actions.onUpload, trailing = { Chevron() }, tag = LibraryTags.Upload)
            }
            KitLinkRow("Account & security", "Theme, password, two-factor, sessions", actions.onAccount, trailing = { Chevron() }, tag = LibraryTags.Account)

            StorageSection(state)

            SbSecondaryButton("Sign out", actions.onSignOut, Modifier.padding(horizontal = SbDimens.screenPadding, vertical = 24.dp).testTag(LibraryTags.SignOut))
        }
    }
}

@Composable
private fun Chevron() {
    com.woodarddigital.soundbucket.core.designsystem.SbIconView(
        com.woodarddigital.soundbucket.core.designsystem.SbIcon.Chevron, SbTheme.colors.muted, size = 20.dp,
    )
}

@Composable
private fun StorageSection(state: LibraryUiState) {
    val c = SbTheme.colors
    val storage = state.storage
    if (storage == null) {
        if (state.storageError != null) {
            Text(state.storageError, color = c.muted, fontSize = 12.sp, modifier = Modifier.padding(SbDimens.screenPadding))
        }
        return
    }
    // Only libraries that use storage get a row; an empty one (say, podcasts that stream) is noise.
    val shown = storage.libraries.filter { it.bytes > 0 }
    if (shown.isEmpty() && storage.allowance?.takeIf { it.maxBytes > 0 } == null) return
    KitSection("Storage", Modifier.padding(top = 12.dp)) {
        val scale = if (state.isAdmin) storage.totalBytes ?: shown.sumOf { it.bytes } else shown.maxOfOrNull { it.bytes } ?: 0L
        val groups = shown.groupBy { it.storage }
        val both = groups.size > 1
        listOf("s3" to "S3 storage", "gdrive" to "Google Drive").forEach { (key, title) ->
            val rows = groups[key].orEmpty()
            if (rows.isEmpty()) return@forEach
            if (both) Text(title, color = c.text2, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 6.dp))
            rows.forEach { lib ->
                Column(Modifier.fillMaxWidth().padding(vertical = 6.dp).testTag("storage_${lib.id}")) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text(lib.name, color = c.text, fontSize = 14.sp, modifier = Modifier.weight(1f))
                        Text(formatBytes(lib.bytes), color = c.muted, fontSize = 13.sp)
                    }
                    SbProgressBar(if (scale > 0) lib.bytes.toFloat() / scale else 0f, Modifier.padding(top = 4.dp))
                }
            }
            if (both) {
                val sub = if (key == "s3") storage.totalsByStorage?.s3 else storage.totalsByStorage?.gdrive
                if (sub != null) KitFact("$title total", formatBytes(sub))
            }
        }
        if (state.isAdmin) {
            storage.totalBytes?.let { KitFact(if (both) "Overall total" else "Total", formatBytes(it)) }
        }
        storage.allowance?.takeIf { it.maxBytes > 0 }?.let {
            KitFact("Your storage", "${formatBytes(it.usedBytes)} of ${formatBytes(it.maxBytes)}")
            SbProgressBar((it.usedBytes.toFloat() / it.maxBytes).coerceIn(0f, 1f), Modifier.padding(top = 4.dp))
        }
    }
}
