package com.woodarddigital.soundbucket.downloads

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleKind
import com.woodarddigital.soundbucket.core.database.entity.DownloadKind
import com.woodarddigital.soundbucket.core.designsystem.SbCard
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbSegmentedTabs
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.core.download.DlPhase
import com.woodarddigital.soundbucket.core.download.DownloadStatus

object DownloadTags {
    const val Button = "download_button"
    const val Note = "download_note"
    const val BookBlock = "book_download"
    const val RuleCard = "auto_rule_card"
}

/** The size a Remove confirmation is asked for: nothing, or this kind of download. */
@Composable
fun RemoveDownloadDialog(kind: String, title: String, onDismiss: () -> Unit, onRemove: () -> Unit) {
    val c = SbTheme.colors
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = c.surface2,
        title = { Text("Remove download?", color = c.text) },
        text = { Text("$title\n${removeBody(kind)}", color = c.text2) },
        confirmButton = { TextButton(onClick = { onRemove(); onDismiss() }) { Text("Remove", color = c.danger) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel", color = c.accentText) } },
    )
}

/**
 * The round download button of an album, playlist, Liked songs or an episode row, as the web's `DownloadButton` and
 * `DlToggle`: a download icon, a progress ring (tap to cancel), a check (tap to remove, after a confirmation) or an alert
 * (tap to retry). It shows nothing when the account may not download and nothing is on the phone.
 */
@Composable
fun DownloadButton(
    kind: String,
    targetId: String,
    canDownload: Boolean,
    title: String,
    modifier: Modifier = Modifier,
) {
    val ui = LocalDownloadUi.current
    val status by ui.collectStatus(kind, targetId)
    DownloadButtonView(
        status, canDownload, title, modifier,
        onStart = { ui.start(kind, targetId) },
        onCancel = { ui.cancel(kind, targetId) },
        onRetry = { ui.retry(kind, targetId) },
        onRemove = { ui.remove(kind, targetId) },
        kind = kind,
    )
}

@Composable
fun DownloadButtonView(
    status: DownloadStatus,
    canDownload: Boolean,
    title: String,
    modifier: Modifier = Modifier,
    onStart: () -> Unit = {},
    onCancel: () -> Unit = {},
    onRetry: () -> Unit = {},
    onRemove: () -> Unit = {},
    kind: String = DownloadKind.ALBUM,
) {
    if (!canDownload && status.phase == DlPhase.None) return
    val c = SbTheme.colors
    var confirm by remember { mutableStateOf(false) }
    val (label, onClick) = when (status.phase) {
        DlPhase.None, DlPhase.Paused -> (if (status.phase == DlPhase.Paused) "Resume download of $title" else "Download $title") to
            { if (status.phase == DlPhase.Paused) onRetry() else onStart() }
        DlPhase.Queued, DlPhase.Preparing, DlPhase.Downloading -> "Cancel download of $title" to onCancel
        DlPhase.Complete -> "Remove download of $title" to { confirm = true }
        DlPhase.Error -> (if (status.retryable) "Retry download of $title" else "Can't download $title") to
            { if (status.retryable) onRetry() }
    }
    Box(
        modifier
            .size(44.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label }
            .testTag(DownloadTags.Button),
        contentAlignment = Alignment.Center,
    ) {
        when (status.phase) {
            DlPhase.None, DlPhase.Paused -> SbIconView(SbIcon.Download, c.text2, size = 24.dp)
            DlPhase.Complete -> Box(
                Modifier.size(26.dp).background(c.accent, CircleShape),
                contentAlignment = Alignment.Center,
            ) { SbIconView(SbIcon.Check, c.onAccent, size = 16.dp, strokeWidth = 3f) }
            DlPhase.Error -> SbIconView(SbIcon.Alert, c.danger, size = 24.dp)
            DlPhase.Queued, DlPhase.Preparing -> ProgressRing(fraction = null)
            DlPhase.Downloading -> ProgressRing(fraction = status.percent / 100f)
        }
    }
    if (confirm) RemoveDownloadDialog(kind, title, onDismiss = { confirm = false }, onRemove = onRemove)
}

/** A ring that fills as a download progresses; [fraction] null draws a quarter turn (waiting). */
@Composable
private fun ProgressRing(fraction: Float?) {
    val c = SbTheme.colors
    Canvas(Modifier.size(26.dp)) {
        val stroke = 3.dp.toPx()
        val inset = stroke / 2
        val s = Size(size.width - stroke, size.height - stroke)
        drawArc(c.borderStrong, 0f, 360f, false, topLeft = Offset(inset, inset), size = s, style = Stroke(stroke))
        drawArc(c.accent, -90f, 360f * (fraction ?: 0.25f), false, topLeft = Offset(inset, inset), size = s, style = Stroke(stroke, cap = StrokeCap.Round))
    }
}

/** The note under an album or playlist header: idle hint, progress, done, stale (with "Update download"), skipped, errors. */
@Composable
fun DownloadNote(kind: String, targetId: String, noun: String, canDownload: Boolean, modifier: Modifier = Modifier) {
    val ui = LocalDownloadUi.current
    val status by ui.collectStatus(kind, targetId)
    DownloadNoteView(status, noun, canDownload, modifier, onUpdate = { ui.update(kind, targetId) })
}

@Composable
fun DownloadNoteView(status: DownloadStatus, noun: String, canDownload: Boolean, modifier: Modifier = Modifier, onUpdate: () -> Unit = {}) {
    if (!canDownload && status.phase == DlPhase.None) return
    val c = SbTheme.colors
    Column(modifier.padding(top = 6.dp).testTag(DownloadTags.Note)) {
        Text(
            DownloadText.note(status, noun),
            color = if (status.phase == DlPhase.Error) c.dangerText else c.muted,
            fontSize = 12.sp,
        )
        if (status.stale && status.phase == DlPhase.Complete) {
            Text(
                "Update download",
                Modifier.heightIn(min = 44.dp).clickable(role = Role.Button, onClick = onUpdate).padding(top = 8.dp),
                color = c.accentText,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
            )
        }
    }
}

/**
 * The book detail's download block (shown when the book can be downloaded or has a download): the button with its size,
 * a status line with Cancel and a progress bar while it runs, and "Remove download" once it is on the phone.
 */
@Composable
fun BookDownloadBlock(itemId: String, title: String, sizeBytes: Long, canDownload: Boolean, modifier: Modifier = Modifier) {
    val ui = LocalDownloadUi.current
    val status by ui.collectStatus(DownloadKind.BOOK, itemId)
    BookDownloadBlockView(
        status, title, sizeBytes, canDownload, modifier,
        onStart = { ui.start(DownloadKind.BOOK, itemId) },
        onCancel = { ui.cancel(DownloadKind.BOOK, itemId) },
        onRetry = { ui.retry(DownloadKind.BOOK, itemId) },
        onRemove = { ui.remove(DownloadKind.BOOK, itemId) },
        onUpdate = { ui.update(DownloadKind.BOOK, itemId) },
    )
}

@Composable
fun BookDownloadBlockView(
    status: DownloadStatus,
    title: String,
    sizeBytes: Long,
    canDownload: Boolean,
    modifier: Modifier = Modifier,
    onStart: () -> Unit = {},
    onCancel: () -> Unit = {},
    onRetry: () -> Unit = {},
    onRemove: () -> Unit = {},
    onUpdate: () -> Unit = {},
) {
    if (!canDownload && status.phase == DlPhase.None) return
    val c = SbTheme.colors
    var confirm by remember { mutableStateOf(false) }
    Column(modifier.fillMaxWidth().testTag(DownloadTags.BookBlock), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        when (status.phase) {
            DlPhase.None, DlPhase.Paused, DlPhase.Error -> {
                if (status.phase != DlPhase.None) {
                    Text(DownloadText.bookStatus(status), color = if (status.phase == DlPhase.Error) c.dangerText else c.muted, fontSize = 12.sp)
                }
                val retry = status.phase != DlPhase.None
                if (status.phase != DlPhase.Error || status.retryable) {
                    BlockButton(
                        when {
                            status.phase == DlPhase.Error -> "Retry download"
                            status.phase == DlPhase.Paused -> "Resume download"
                            else -> "Download for offline · ${formatBytes(sizeBytes)}"
                        },
                        if (retry) onRetry else onStart,
                    )
                }
            }
            DlPhase.Queued, DlPhase.Preparing, DlPhase.Downloading -> {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(DownloadText.bookStatus(status), Modifier.weight(1f), color = c.text2, fontSize = 13.sp)
                    Text(
                        "Cancel",
                        Modifier.heightIn(min = 44.dp).clickable(role = Role.Button, onClick = onCancel).padding(start = 12.dp, top = 12.dp, bottom = 12.dp),
                        color = c.accentText, fontSize = 14.sp, fontWeight = FontWeight.SemiBold,
                    )
                }
                SbProgressBar(status.percent / 100f, height = 4.dp)
            }
            DlPhase.Complete -> {
                Text(
                    if (status.gone) DownloadText.GONE else DownloadText.bookStatus(status),
                    color = c.text2, fontSize = 13.sp,
                )
                if (status.stale) BlockButton("Update download", onUpdate)
                BlockButton("Remove download", { confirm = true })
            }
        }
    }
    if (confirm) RemoveDownloadDialog(DownloadKind.BOOK, title, onDismiss = { confirm = false }, onRemove = onRemove)
}

@Composable
private fun BlockButton(label: String, onClick: () -> Unit) {
    val c = SbTheme.colors
    Box(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .border(BorderStroke(1.dp, c.borderStrong), RoundedCornerShape(24.dp))
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) { Text(label, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold) }
}

/** Days offered for "delete played after". */
val DELETE_PLAYED_OPTIONS: List<Pair<Int?, String>> = listOf(null to "Keep", 1 to "1 day", 7 to "7 days", 30 to "30 days")

/** How many unplayed episodes a podcast rule keeps (0 is off). */
val KEEP_OPTIONS: List<Int> = listOf(0, 1, 3, 5)

/**
 * Auto-download rules, device-local. A podcast: keep the newest N unplayed and delete played ones after X days. Liked songs
 * and a playlist: keep the whole list on the phone. Rules run on Wi-Fi (the 12 hour job and when the app opens) and never
 * go over the storage cap or fetch what you removed by hand.
 */
@Composable
fun AutoRuleCard(kind: String, targetId: String, title: String, modifier: Modifier = Modifier) {
    val ui = LocalDownloadUi.current
    val id = AutoRuleKind.ruleId(kind, targetId)
    val rule by ui.collectRule(id)
    AutoRuleCardView(
        kind, rule, modifier,
        onChange = { keep, days ->
            if (keep <= 0 && kind == AutoRuleKind.PODCAST) ui.clearRule(id)
            else ui.setRule(AutoRuleEntity(id, kind, targetId, title, keep, days, rule?.createdAt ?: System.currentTimeMillis()))
        },
        onToggle = { on ->
            if (on) ui.setRule(AutoRuleEntity(id, kind, targetId, title, 0, null, System.currentTimeMillis())) else ui.clearRule(id)
        },
    )
}

@Composable
fun AutoRuleCardView(
    kind: String,
    rule: AutoRuleEntity?,
    modifier: Modifier = Modifier,
    onChange: (keep: Int, deletePlayedDays: Int?) -> Unit = { _, _ -> },
    onToggle: (Boolean) -> Unit = {},
) {
    val c = SbTheme.colors
    SbCard(modifier.testTag(DownloadTags.RuleCard)) {
        if (kind == AutoRuleKind.PODCAST) {
            Text("Auto-download on this phone", color = c.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            Text(
                "Keeps the newest unplayed episodes on this phone while you are on Wi-Fi.",
                Modifier.padding(top = 2.dp, bottom = 10.dp), color = c.muted, fontSize = 12.sp,
            )
            val keep = rule?.keepCount ?: 0
            SbSegmentedTabs(
                KEEP_OPTIONS.map { if (it == 0) "Off" else "Latest $it" },
                KEEP_OPTIONS.indexOf(keep).coerceAtLeast(0),
                { onChange(KEEP_OPTIONS[it], rule?.deletePlayedDays) },
            )
            if (keep > 0) {
                Text("Delete played episodes", Modifier.padding(top = 14.dp, bottom = 8.dp), color = c.text2, fontSize = 13.sp)
                SbSegmentedTabs(
                    DELETE_PLAYED_OPTIONS.map { it.second },
                    DELETE_PLAYED_OPTIONS.indexOfFirst { it.first == rule?.deletePlayedDays }.coerceAtLeast(0),
                    { onChange(keep, DELETE_PLAYED_OPTIONS[it].first) },
                )
            }
        } else {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Keep downloaded", color = c.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                    Text(
                        if (kind == AutoRuleKind.LIKED) "New liked songs are downloaded on Wi-Fi." else "Changes to this playlist are downloaded on Wi-Fi.",
                        color = c.muted, fontSize = 12.sp,
                    )
                }
                Switch(
                    checked = rule != null,
                    onCheckedChange = onToggle,
                    colors = SwitchDefaults.colors(checkedTrackColor = c.accent, checkedThumbColor = c.onAccent),
                    modifier = Modifier.semantics { contentDescription = "Keep downloaded" },
                )
            }
        }
    }
}
