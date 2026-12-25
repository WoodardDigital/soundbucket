package com.woodarddigital.soundbucket.shares

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.runtime.collectAsState
import com.woodarddigital.soundbucket.common.KitTextAction
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatClock
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.player.PreviewState

/** Shows the share sheet while [vm] has one open. The shell puts this once, above the screens. */
@Composable
fun ShareSheetHost(vm: ShareViewModel) {
    val state by vm.state.collectAsState()
    val sheet = state.sheet ?: return
    ShareSheet(
        sheet = sheet,
        ttlDays = state.limits?.ttlDays ?: 30,
        offline = state.offline,
        actions = ShareSheetActions(
            onClose = vm::closeSheet, onDragStart = vm::dragStart, onDragEnd = vm::dragEnd,
            onNudgeStart = vm::nudgeStart, onNudgeEnd = vm::nudgeEnd, onMoveWindow = vm::moveWindow,
            onStartHere = vm::startAtPosition, onPreview = vm::togglePreview, onCreate = vm::createLink, onRetry = vm::tryAgain,
        ),
    )
}

class ShareSheetActions(
    val onClose: () -> Unit = {},
    val onDragStart: (Float) -> Unit = {},
    val onDragEnd: (Float) -> Unit = {},
    val onNudgeStart: (Long) -> Unit = {},
    val onNudgeEnd: (Long) -> Unit = {},
    val onMoveWindow: (Long) -> Unit = {},
    val onStartHere: () -> Unit = {},
    val onPreview: () -> Unit = {},
    val onCreate: () -> Unit = {},
    val onRetry: () -> Unit = {},
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ShareSheet(sheet: ShareSheetState, ttlDays: Int, offline: Boolean, actions: ShareSheetActions) {
    val c = SbTheme.colors
    ModalBottomSheet(
        onDismissRequest = actions.onClose,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = c.surface2,
        contentColor = c.text,
    ) {
        ShareSheetContent(sheet, ttlDays, offline, actions)
    }
}

/** The inside of the sheet, drawable without a window (screenshots, tests). */
@Composable
fun ShareSheetContent(sheet: ShareSheetState, ttlDays: Int, offline: Boolean, actions: ShareSheetActions, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    Column(
        modifier.fillMaxWidth().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 20.dp).testTag(ShareTags.Sheet),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            SbCover(sheet.target.coverId.orEmpty(), sheet.target.coverHash, sheet.target.title, CoverSize.Thumb, Modifier.size(56.dp), RoundedCornerShape(6.dp))
            Column(Modifier.weight(1f)) {
                Text(if (sheet.isPlaylist) ShareText.PlaylistTitle else "Share a clip", color = c.muted, fontSize = 12.sp)
                Text(sheet.target.title, color = c.text, fontSize = 17.sp, fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (sheet.target.subtitle.isNotBlank()) Text(sheet.target.subtitle, color = c.text2, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        when (sheet.phase) {
            SharePhase.Editing -> Editing(sheet, offline, actions)
            SharePhase.Creating, SharePhase.Preparing -> Progress()
            SharePhase.Done -> Done(sheet, ttlDays, actions)
            SharePhase.Failed -> Failed(sheet, actions)
        }
    }
}

@Composable
private fun Editing(sheet: ShareSheetState, offline: Boolean, a: ShareSheetActions) {
    val c = SbTheme.colors
    if (sheet.isPlaylist) return PlaylistConfirm(sheet, offline, a)
    when (sheet.length) {
        LengthState.Checking -> return Text(ShareText.CheckingLength, color = c.muted, fontSize = 14.sp, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }.testTag(ShareTags.Checking))
        LengthState.Unknown -> return Text(ShareText.UnknownLength, color = c.muted, fontSize = 14.sp, modifier = Modifier.testTag(ShareTags.Unknown))
        LengthState.Known -> Unit
    }
    if (!sheet.range.shareable) {
        Text(ShareText.TooShortItem, color = c.muted, fontSize = 14.sp)
        return
    }
    ShareRangePicker(sheet.range, true, a.onDragStart, a.onDragEnd, a.onNudgeStart, a.onNudgeEnd, a.onMoveWindow)
    if (sheet.loadedInPlayer) KitTextAction("Start at current position", a.onStartHere, Modifier.testTag(ShareTags.StartHere))
    SbSecondaryButton(
        when (sheet.preview) {
            PreviewState.Loading -> "Loading preview…"
            PreviewState.Playing -> "Stop preview"
            else -> "Preview"
        },
        a.onPreview, Modifier.testTag(ShareTags.Preview),
        loading = sheet.preview == PreviewState.Loading,
    )
    (sheet.preview as? PreviewState.Failed)?.let { Text(it.message, color = c.dangerText, fontSize = 13.sp) }
    val error = sheet.error ?: if (offline) ShareText.Offline else null
    if (error != null) Text(error, color = c.dangerText, fontSize = 13.sp, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
    SbPrimaryButton("Create link", a.onCreate, Modifier.testTag(ShareTags.Create), enabled = !offline)
}

/** A playlist has no range to pick: the words, any error, and Create link. */
@Composable
private fun PlaylistConfirm(sheet: ShareSheetState, offline: Boolean, a: ShareSheetActions) {
    val c = SbTheme.colors
    Text(sheet.confirmText.orEmpty(), color = c.text2, fontSize = 14.sp, modifier = Modifier.testTag(ShareTags.PlaylistConfirm))
    val error = sheet.error ?: if (offline) ShareText.Offline else null
    if (error != null) Text(error, color = c.dangerText, fontSize = 13.sp, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
    SbPrimaryButton("Create link", a.onCreate, Modifier.testTag(ShareTags.Create), enabled = !offline)
}

@Composable
private fun Progress() {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().padding(vertical = 24.dp).semantics { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        CircularProgressIndicator(Modifier.size(24.dp), color = c.accent, strokeWidth = 2.5.dp)
        Text(ShareText.Preparing, color = c.text, fontSize = 15.sp)
    }
}

@Composable
private fun Done(sheet: ShareSheetState, ttlDays: Int, a: ShareSheetActions) {
    val c = SbTheme.colors
    val share = sheet.result ?: return
    val context = LocalContext.current
    val copy = rememberCopyLink()
    // The system share sheet opens by itself once; the buttons are for the second time.
    LaunchedEffect(share.id) { context.startShareChooser(share.url, share.title) }
    Text("Your link is ready", color = c.text, fontSize = 16.sp, fontWeight = FontWeight.Bold, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
    Text(
        share.url, color = c.text, fontFamily = FontFamily.Monospace, fontSize = 13.sp,
        modifier = Modifier.fillMaxWidth().background(c.chip, RoundedCornerShape(8.dp)).padding(12.dp).testTag(ShareTags.Link),
    )
    if (sheet.isPlaylist) {
        Text(ShareText.songs(share.trackCount ?: sheet.target.trackCount), color = c.text2, fontSize = 13.sp)
    } else {
        Text("${formatClock(share.startMs)} to ${formatClock(share.endMs)} · ${ShareText.capText(share.endMs - share.startMs)}", color = c.text2, fontSize = 13.sp)
    }
    if (sheet.clamped) Text(ShareText.clamped(sheet.range.endMs, share.endMs, ::formatClock), color = c.text2, fontSize = 13.sp, modifier = Modifier.testTag("share_clamped"))
    sheet.note?.let { Text(it, color = c.text2, fontSize = 13.sp) }
    Text(if (sheet.isPlaylist) ShareText.playlistExpiryNote(ttlDays) else ShareText.expiryNote(ttlDays), color = c.muted, fontSize = 12.sp)
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        SbPrimaryButton("Share…", { context.startShareChooser(share.url, share.title) }, Modifier.weight(1f).testTag(ShareTags.Share))
        SbSecondaryButton("Copy", { copy(share.url) }, Modifier.weight(1f).testTag(ShareTags.Copy))
    }
    KitTextAction("Done", a.onClose, Modifier.testTag(ShareTags.Done))
}

@Composable
private fun Failed(sheet: ShareSheetState, a: ShareSheetActions) {
    val c = SbTheme.colors
    Text(sheet.error ?: ShareText.failure(null), color = c.dangerText, fontSize = 14.sp, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
    SbPrimaryButton("Try again", a.onRetry, Modifier.testTag(ShareTags.Retry))
    KitTextAction("Close", a.onClose)
}
