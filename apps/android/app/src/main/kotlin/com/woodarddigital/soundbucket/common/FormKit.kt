package com.woodarddigital.soundbucket.common

import android.content.ClipData
import android.content.Intent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.platform.toClipEntry
import com.woodarddigital.soundbucket.core.designsystem.SbCard
import com.woodarddigital.soundbucket.core.designsystem.SbChip
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbSectionHeader
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import kotlinx.coroutines.launch
import androidx.compose.runtime.rememberCoroutineScope

/*
 * Small building blocks the A5 screens share (account, admin, upload, Drive, requests): a titled card, rows, a choice
 * made of chips, a confirm dialog and copy/share of a link. Everything draws from the theme tokens.
 */

/** A section title above a card of rows. */
@Composable
fun KitSection(title: String, modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Column(modifier.fillMaxWidth().padding(horizontal = SbDimens.screenPadding)) {
        SbSectionHeader(title, Modifier.padding(horizontal = 0.dp))
        SbCard(content = content)
    }
}

/** Label and value on one line (a fact). */
@Composable
fun KitFact(label: String, value: String, modifier: Modifier = Modifier, mono: Boolean = false) {
    val c = SbTheme.colors
    Row(modifier.fillMaxWidth().padding(vertical = 4.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.Top) {
        Text(label, color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(end = 12.dp))
        Text(
            value, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.Medium,
            fontFamily = if (mono) FontFamily.Monospace else null, modifier = Modifier.weight(1f, fill = false),
        )
    }
}

/** Help text of the per-library "Sermons" layout switch (book libraries). */
const val SERMONS_HELP = "Each file is its own book. Top folders are preachers."

/** A row with a title, a note and a switch. */
@Composable
fun KitSwitchRow(title: String, note: String?, checked: Boolean, onChange: (Boolean) -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, tag: String? = null) {
    val c = SbTheme.colors
    Row(
        modifier.fillMaxWidth().heightIn(min = 56.dp).padding(vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, color = c.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            if (note != null) Text(note, color = c.muted, fontSize = 12.sp)
        }
        Switch(
            checked = checked,
            onCheckedChange = onChange,
            enabled = enabled,
            colors = SwitchDefaults.colors(checkedTrackColor = c.accent, checkedThumbColor = c.onAccent),
            modifier = Modifier.semantics { contentDescription = title }.then(if (tag != null) Modifier.testTag(tag) else Modifier),
        )
    }
}

/** A titled choice among a few values, as chips. [options] are `(value, label)`; a null [selected] highlights nothing. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun KitChoiceRow(
    title: String,
    options: List<Pair<String?, String>>,
    selected: String?,
    onSelect: (String?) -> Unit,
    modifier: Modifier = Modifier,
    note: String? = null,
    enabled: Boolean = true,
    tag: String? = null,
    /** Options shown but not selectable (greyed out). */
    disabledValues: Set<String?> = emptySet(),
) {
    val c = SbTheme.colors
    Column(modifier.fillMaxWidth().padding(vertical = 8.dp).then(if (tag != null) Modifier.testTag(tag) else Modifier)) {
        Text(title, color = c.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        if (note != null) Text(note, color = c.muted, fontSize = 12.sp)
        FlowRow(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            options.forEach { (value, label) ->
                SbChip(label, selected == value, { if (enabled) onSelect(value) }, enabled = enabled && value !in disabledValues)
            }
        }
    }
}

/** A tappable row that opens something: title, optional subtitle and a trailing slot. */
@Composable
fun KitLinkRow(title: String, subtitle: String?, onClick: () -> Unit, modifier: Modifier = Modifier, trailing: (@Composable () -> Unit)? = null, tag: String? = null) {
    val c = SbTheme.colors
    Row(
        modifier.fillMaxWidth().heightIn(min = 56.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .then(if (tag != null) Modifier.testTag(tag) else Modifier)
            .padding(horizontal = SbDimens.screenPadding, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, color = c.text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            if (subtitle != null) Text(subtitle, color = c.muted, fontSize = 13.sp)
        }
        trailing?.invoke()
    }
}

/** A small rounded label ("Admin", "Disabled", "2FA on"). [danger] draws it in the danger colour. */
@Composable
fun KitPill(text: String, modifier: Modifier = Modifier, danger: Boolean = false, accent: Boolean = false) {
    val c = SbTheme.colors
    val color = when {
        danger -> c.dangerText
        accent -> c.accentText
        else -> c.text2
    }
    Box(
        modifier.border(BorderStroke(1.dp, if (danger) c.dangerText else c.border), RoundedCornerShape(50)).padding(horizontal = 10.dp, vertical = 3.dp),
        contentAlignment = Alignment.Center,
    ) { Text(text, color = color, fontSize = 12.sp, fontWeight = FontWeight.SemiBold) }
}

/** A text-only action under a card, in the accent or the danger colour. */
@Composable
fun KitTextAction(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, danger: Boolean = false, enabled: Boolean = true) {
    val c = SbTheme.colors
    Box(
        modifier.heightIn(min = 44.dp).clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.CenterStart,
    ) {
        Text(text, color = if (danger) c.danger else c.accentText, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
    }
}

/** A confirmation: a title, the consequence and two buttons. [destructive] colours the confirm button. */
@Composable
fun KitConfirmDialog(
    title: String,
    text: String,
    confirmLabel: String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    dismissLabel: String = "Cancel",
    destructive: Boolean = false,
    confirmEnabled: Boolean = true,
    body: (@Composable ColumnScope.() -> Unit)? = null,
) {
    val c = SbTheme.colors
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = c.surface2,
        title = { Text(title, color = c.text) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(text, color = c.text2, fontSize = 14.sp)
                body?.invoke(this)
            }
        },
        confirmButton = {
            TextButton(onConfirm, enabled = confirmEnabled) {
                Text(confirmLabel, color = if (destructive) c.danger else c.accentText, fontWeight = FontWeight.Bold)
            }
        },
        dismissButton = { TextButton(onDismiss) { Text(dismissLabel, color = c.text2) } },
    )
}

/**
 * A plain-text clip flagged sensitive, so the keyboard and the system's paste preview do not show it. Android 13 reads
 * `ClipDescription.EXTRA_IS_SENSITIVE`; older keyboards read the same key under its literal name.
 */
fun sensitiveClip(label: String, text: String): ClipData {
    val clip = ClipData.newPlainText(label, text)
    clip.description.extras = android.os.PersistableBundle().apply { putBoolean(SENSITIVE_CLIP_EXTRA, true) }
    return clip
}

/** `ClipDescription.EXTRA_IS_SENSITIVE` (API 33) under its literal name, which older versions honour too. */
const val SENSITIVE_CLIP_EXTRA = "android.content.extra.IS_SENSITIVE"

/** Copies [text] to the clipboard, marked sensitive (links and codes here are one-time secrets), and returns a lambda to call on a tap. */
@Composable
fun rememberCopy(label: String = "SoundBucket"): (String) -> Unit {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    return { text -> scope.launch { clipboard.setClipEntry(sensitiveClip(label, text).toClipEntry()) } }
}

/** Opens the system share sheet with [text]. */
@Composable
fun rememberShare(): (String) -> Unit {
    val context = LocalContext.current
    return { text ->
        val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
        context.startActivity(Intent.createChooser(send, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
}

/** A one-time link or code with Copy and Share, shown in a dialog (an admin's reset link or invite). */
@Composable
fun KitLinkDialog(title: String, note: String, link: String, onDismiss: () -> Unit) {
    val c = SbTheme.colors
    val copy = rememberCopy()
    val share = rememberShare()
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = c.surface2,
        title = { Text(title, color = c.text) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(link, color = c.text, fontFamily = FontFamily.Monospace, fontSize = 13.sp, modifier = Modifier.testTag("link_text"))
                Text(note, color = c.muted, fontSize = 12.sp)
                Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    KitTextAction("Copy", { copy(link) })
                    KitTextAction("Share", { share(link) })
                }
            }
        },
        confirmButton = { TextButton(onDismiss) { Text("Done", color = c.accentText, fontWeight = FontWeight.Bold) } },
    )
}
