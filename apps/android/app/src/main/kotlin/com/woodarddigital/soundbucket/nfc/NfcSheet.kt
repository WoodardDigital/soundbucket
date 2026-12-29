package com.woodarddigital.soundbucket.nfc

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.IntentFilter
import androidx.core.content.ContextCompat
import android.content.ContextWrapper
import android.content.Intent
import android.nfc.NfcAdapter
import android.provider.Settings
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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.woodarddigital.soundbucket.common.KitSwitchRow
import com.woodarddigital.soundbucket.common.KitTextAction
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbSegmentedTabs
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.core.player.RepeatChoice

/** Shows the write sheet while [vm] has one open, and keeps reader mode on while it waits. The shell puts this once. */
@Composable
fun NfcSheetHost(vm: NfcWriteViewModel) {
    val state by vm.state.collectAsState()
    val sheet = state ?: return
    val nfcOn = rememberNfcEnabled()
    // On for as long as the sheet is open, so a tag is not handed to the system while it is being written or just after.
    ReaderModeEffect(active = nfcOn, onTag = vm::onTag)
    NfcSheet(
        sheet, nfcOn,
        NfcSheetActions(onClose = vm::close, onRepeat = vm::setRepeat, onShuffle = vm::setShuffle, onTryAgain = vm::tryAgain, onOthers = vm::setOthersCanUse),
    )
}

class NfcSheetActions(
    val onClose: () -> Unit = {},
    val onRepeat: (RepeatChoice) -> Unit = {},
    val onShuffle: (Boolean) -> Unit = {},
    val onOpenSettings: () -> Unit = {},
    val onTryAgain: () -> Unit = {},
    val onOthers: (Boolean) -> Unit = {},
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NfcSheet(sheet: NfcSheetState, nfcOn: Boolean, actions: NfcSheetActions) {
    val c = SbTheme.colors
    val context = LocalContext.current
    val withSettings = remember(actions, context) {
        NfcSheetActions(actions.onClose, actions.onRepeat, actions.onShuffle, { context.openNfcSettings() }, actions.onTryAgain, actions.onOthers)
    }
    ModalBottomSheet(
        onDismissRequest = actions.onClose,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = c.surface2,
        contentColor = c.text,
    ) {
        NfcSheetContent(sheet, nfcOn, withSettings)
    }
}

/** The inside of the sheet, drawable without a window (screenshots, tests). */
@Composable
fun NfcSheetContent(sheet: NfcSheetState, nfcOn: Boolean, actions: NfcSheetActions, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    val target = sheet.target
    Column(
        modifier.fillMaxWidth().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 20.dp).testTag(NfcTags.Sheet),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            SbCover(target.coverId.orEmpty(), target.coverHash, target.title, CoverSize.Thumb, Modifier.size(56.dp), RoundedCornerShape(6.dp))
            Column(Modifier.weight(1f)) {
                Text(NfcText.ActionLabel, color = c.muted, fontSize = 12.sp)
                Text(target.title, color = c.text, fontSize = 17.sp, fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (target.subtitle.isNotBlank()) Text(target.subtitle, color = c.text2, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (sheet.editable) Options(sheet, actions)
        // Shown whatever the phase: its note may arrive while the tag is being written.
        if (sheet.canShareWithOthers) {
            if (sheet.phase != NfcPhase.Done) Others(sheet, actions) else OthersNote(sheet)
        }
        when {
            sheet.phase == NfcPhase.Done -> Done(actions)
            !nfcOn -> NfcOff(actions)
            sheet.phase == NfcPhase.Writing -> Busy(NfcText.Writing, NfcTags.Waiting)
            else -> {
                if (sheet.phase == NfcPhase.Failed) {
                    Text(
                        NfcText.failure(sheet.result ?: WriteResult.Failed), color = c.dangerText, fontSize = 14.sp,
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }.testTag(NfcTags.Failed),
                    )
                    SbPrimaryButton(NfcText.TryAgain, actions.onTryAgain, Modifier.testTag(NfcTags.TryAgain))
                } else {
                    Busy(NfcText.HoldTag, NfcTags.Waiting)
                }
                KitTextAction("Close", actions.onClose, Modifier.testTag(NfcTags.Close))
            }
        }
    }
}

@Composable
private fun Options(sheet: NfcSheetState, a: NfcSheetActions) {
    val c = SbTheme.colors
    val kind = sheet.target.kind
    if (!TagOptions.hasOptions(kind)) {
        Text(NfcText.ResumeNote, color = c.text2, fontSize = 14.sp)
        return
    }
    val choices = TagOptions.repeatChoices(kind)
    if (kind == TagKind.Track) {
        KitSwitchRow(NfcText.TrackRepeat, null, sheet.repeat == RepeatChoice.One, { a.onRepeat(if (it) RepeatChoice.One else RepeatChoice.Off) }, tag = NfcTags.TrackRepeat)
    } else {
        Text(NfcText.Repeat, color = c.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        SbSegmentedTabs(
            choices.map { it.label() }, choices.indexOf(sheet.repeat).coerceAtLeast(0), { a.onRepeat(choices[it]) },
            Modifier.testTag(NfcTags.Repeat),
        )
    }
    if (TagOptions.hasShuffle(kind)) KitSwitchRow(NfcText.Shuffle, null, sheet.shuffle, a.onShuffle, tag = NfcTags.Shuffle)
}

@Composable
private fun Others(sheet: NfcSheetState, a: NfcSheetActions) {
    val c = SbTheme.colors
    KitSwitchRow(NfcText.OthersCanUse, NfcText.OthersHelp, sheet.othersCanUse, a.onOthers, enabled = sheet.editable, tag = NfcTags.Others)
    OthersNote(sheet)
}

/** The line that says the setting could not be changed; shown while editing and after the tag is written. */
@Composable
private fun OthersNote(sheet: NfcSheetState) {
    val c = SbTheme.colors
    sheet.othersNote?.let {
        Text(it, color = c.dangerText, fontSize = 13.sp, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }.testTag(NfcTags.OthersNote))
    }
}

private fun RepeatChoice.label() = when (this) { RepeatChoice.Off -> "Off"; RepeatChoice.All -> "All"; RepeatChoice.One -> "One" }

@Composable
private fun Busy(text: String, tag: String) {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().padding(vertical = 16.dp).semantics { liveRegion = LiveRegionMode.Polite }.testTag(tag),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        CircularProgressIndicator(Modifier.size(24.dp), color = c.accent, strokeWidth = 2.5.dp)
        Text(text, color = c.text, fontSize = 15.sp)
    }
}

@Composable
private fun NfcOff(a: NfcSheetActions) {
    val c = SbTheme.colors
    Text(NfcText.NfcOff, color = c.text, fontSize = 15.sp, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }.testTag(NfcTags.Off))
    SbPrimaryButton(NfcText.OpenNfcSettings, a.onOpenSettings, Modifier.testTag(NfcTags.Settings))
    KitTextAction("Close", a.onClose, Modifier.testTag(NfcTags.Close))
}

@Composable
private fun Done(a: NfcSheetActions) {
    val c = SbTheme.colors
    Text(NfcText.Written, color = c.text, fontSize = 16.sp, fontWeight = FontWeight.Bold, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }.testTag(NfcTags.Written))
    Text(NfcText.WrittenNote, color = c.text2, fontSize = 13.sp)
    SbPrimaryButton("Done", a.onClose, Modifier.testTag(NfcTags.Done))
}

private fun Context.openNfcSettings() {
    runCatching { startActivity(Intent(Settings.ACTION_NFC_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

/** Whether NFC is turned on in system settings: read when the screen comes back and whenever the system says it changed. */
@Composable
fun rememberNfcEnabled(): Boolean {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var on by remember { mutableStateOf(NfcAdapter.getDefaultAdapter(context)?.isEnabled == true) }
    DisposableEffect(lifecycle) {
        fun read() { on = NfcAdapter.getDefaultAdapter(context)?.isEnabled == true }
        val observer = LifecycleEventObserver { _, e -> if (e == Lifecycle.Event.ON_RESUME) read() }
        lifecycle.addObserver(observer)
        // Turned on or off from the quick settings while the sheet is open.
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context, intent: Intent) = read()
        }
        ContextCompat.registerReceiver(context, receiver, IntentFilter(NfcAdapter.ACTION_ADAPTER_STATE_CHANGED), ContextCompat.RECEIVER_NOT_EXPORTED)
        onDispose {
            lifecycle.removeObserver(observer)
            runCatching { context.unregisterReceiver(receiver) }
        }
    }
    return on
}

private const val READER_FLAGS = NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_NFC_B or
    NfcAdapter.FLAG_READER_NFC_F or NfcAdapter.FLAG_READER_NFC_V

/**
 * While [active] and the screen is resumed, takes tags for this app only: a tag that already holds a play link then does not
 * start playback while it is being written. Off again when the sheet closes or the activity pauses.
 */
@Composable
fun ReaderModeEffect(active: Boolean, onTag: (android.nfc.Tag) -> Unit) {
    val activity = LocalContext.current.findActivity()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val latest = rememberUpdatedState(onTag)
    DisposableEffect(active, activity, lifecycle) {
        val adapter = if (active && activity != null) NfcAdapter.getDefaultAdapter(activity) else null
        if (adapter == null || activity == null) return@DisposableEffect onDispose {}
        fun enable() { runCatching { adapter.enableReaderMode(activity, { tag -> latest.value(tag) }, READER_FLAGS, null) } }
        fun disable() { runCatching { adapter.disableReaderMode(activity) } }
        // Adding the observer replays to the current state, so a resumed screen enables at once.
        val observer = LifecycleEventObserver { _, e ->
            when (e) {
                Lifecycle.Event.ON_RESUME -> enable()
                Lifecycle.Event.ON_PAUSE -> disable()
                else -> Unit
            }
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            disable()
        }
    }
}
