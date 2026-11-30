package com.woodarddigital.soundbucket.downloads

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.core.database.entity.AutoRuleEntity
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbDimens
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbIcon
import com.woodarddigital.soundbucket.core.designsystem.SbIconView
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.core.download.DlPhase
import com.woodarddigital.soundbucket.core.download.RemoveFinished
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.music.MusicSelect

object DownloadsTags {
    const val StorageCard = "downloads_storage"
    const val WifiSwitch = "downloads_wifi"
    const val RemoveAll = "downloads_remove_all"
    const val Empty = "downloads_empty"
    fun row(id: String) = "download_row_$id"
}

/** What the Downloads screen can do. */
class DownloadsActions(
    val onBack: () -> Unit = {},
    val onOpen: (DownloadRow) -> Unit = {},
    val onWifi: (Boolean) -> Unit = {},
    val onCharging: (Boolean) -> Unit = {},
    val onCap: (Long) -> Unit = {},
    val onExternal: (Boolean) -> Unit = {},
    val onRemoveFinished: (RemoveFinished) -> Unit = {},
    val onCancel: (String) -> Unit = {},
    val onRetry: (String) -> Unit = {},
    val onRemove: (String) -> Unit = {},
    val onUpdate: (String) -> Unit = {},
    val onRemoveAll: () -> Unit = {},
    val onClearRule: (String) -> Unit = {},
)

@Composable
fun DownloadsScreen(onBack: () -> Unit, onOpen: (DownloadRow) -> Unit, vm: DownloadsViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    val actions = remember(vm, onBack, onOpen) {
        DownloadsActions(
            onBack, onOpen, vm::setWifiOnly, vm::setChargingOnly, vm::setCap, vm::setExternal, vm::setRemoveFinished,
            vm::cancel, vm::retry, vm::remove, vm::update, vm::removeAll, vm::clearRule,
        )
    }
    DownloadsContent(state, actions)
}

@Composable
fun DownloadsContent(state: DownloadsUiState, actions: DownloadsActions, modifier: Modifier = Modifier) {
    SbScreenScaffold("Downloads", modifier, onBack = actions.onBack) {
        if (!state.loaded) {
            SbLoading()
            return@SbScreenScaffold
        }
        var removing by remember { mutableStateOf<DownloadRow?>(null) }
        var removingAll by remember { mutableStateOf(false) }
        LazyColumn(Modifier.fillMaxWidth(), contentPadding = PaddingValues(bottom = 32.dp)) {
            item("storage") { StorageCard(state) }
            item("settings") { SettingsCard(state, actions) }
            if (state.active.isNotEmpty()) {
                item("h_active") { SectionHeader("Downloading") }
                items(state.active, key = { "a:${it.id}" }) { ActiveRow(it, state.wifiOnly, actions) { r -> removing = r } }
            }
            section("Audiobooks", state.books, "books", actions) { removing = it }
            section("Albums", state.albums, "albums", actions) { removing = it }
            section("Playlists", state.playlists, "playlists", actions) { removing = it }
            section("Podcast episodes", state.episodes, "episodes", actions) { removing = it }
            if (state.rules.isNotEmpty()) {
                item("h_rules") { SectionHeader("Auto-download rules") }
                items(state.rules, key = { "r:${it.id}" }) { RuleRow(it, actions) }
            }
            if (!state.isEmpty) {
                item("remove_all") {
                    Box(
                        Modifier
                            .padding(horizontal = SbDimens.screenPadding, vertical = 24.dp)
                            .fillMaxWidth()
                            .heightIn(min = 52.dp)
                            .border(BorderStroke(1.dp, SbTheme.colors.borderStrong), RoundedCornerShape(24.dp))
                            .clickable(role = Role.Button) { removingAll = true }
                            .testTag(DownloadsTags.RemoveAll),
                        contentAlignment = Alignment.Center,
                    ) { Text("Remove all downloads", color = SbTheme.colors.danger, fontSize = 15.sp, fontWeight = FontWeight.SemiBold) }
                }
            } else {
                item("empty") {
                    SbEmptyState(DownloadText.EMPTY_SCREEN, modifier = Modifier.padding(top = 24.dp).testTag(DownloadsTags.Empty))
                }
            }
        }
        removing?.let { r ->
            RemoveDownloadDialog(r.kind, r.title, onDismiss = { removing = null }, onRemove = { actions.onRemove(r.id) })
        }
        if (removingAll) {
            val c = SbTheme.colors
            AlertDialog(
                onDismissRequest = { removingAll = false },
                containerColor = c.surface2,
                title = { Text("Remove all downloads?", color = c.text) },
                text = { Text("Everything saved on this phone is deleted. Nothing changes on the server.", color = c.text2) },
                confirmButton = { TextButton(onClick = { actions.onRemoveAll(); removingAll = false }) { Text("Remove all", color = c.danger) } },
                dismissButton = { TextButton(onClick = { removingAll = false }) { Text("Keep them", color = c.accentText) } },
            )
        }
    }
}

private fun androidx.compose.foundation.lazy.LazyListScope.section(
    title: String,
    rows: List<DownloadRow>,
    key: String,
    actions: DownloadsActions,
    onRemove: (DownloadRow) -> Unit,
) {
    if (rows.isEmpty()) return
    item("h_$key") { SectionHeader(title, formatBytes(rows.sumOf { it.status.totalBytes })) }
    items(rows, key = { "d:${it.id}" }) { DoneRow(it, actions, onRemove) }
}

@Composable
private fun SectionHeader(title: String, trailing: String? = null) {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().padding(start = SbDimens.screenPadding, end = SbDimens.screenPadding, top = 28.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.Bottom,
    ) {
        Text(title, color = c.text, style = MaterialTheme.typography.titleLarge)
        if (trailing != null) Text(trailing, color = c.muted, fontSize = 12.sp)
    }
}

@Composable
private fun StorageCard(state: DownloadsUiState) {
    val c = SbTheme.colors
    Column(
        Modifier
            .padding(start = SbDimens.screenPadding, end = SbDimens.screenPadding, top = 12.dp)
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(c.surface2)
            .padding(16.dp)
            .testTag(DownloadsTags.StorageCard),
    ) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.Bottom) {
            Text("${formatBytes(state.usedBytes)} on this phone", color = c.text, style = MaterialTheme.typography.titleLarge)
            Text(
                when {
                    state.capBytes > 0 -> "of ${formatBytes(state.capBytes)} limit"
                    state.freeBytes != null -> "${formatBytes(state.freeBytes)} free"
                    else -> "No limit"
                },
                color = c.muted, fontSize = 12.sp,
            )
        }
        SbProgressBar(state.usedFraction, Modifier.padding(top = 12.dp), height = 8.dp)
        Text(
            "Used by SoundBucket on this phone. Downloads play offline and are kept when you sign out.",
            Modifier.padding(top = 10.dp), color = c.muted, fontSize = 12.sp, lineHeight = 18.sp,
        )
    }
}

@Composable
private fun SettingRow(title: String, note: String, checked: Boolean, onChange: (Boolean) -> Unit, tag: String? = null) {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(start = 16.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, color = c.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            Text(note, color = c.muted, fontSize = 12.sp)
        }
        Switch(
            checked = checked,
            onCheckedChange = onChange,
            colors = SwitchDefaults.colors(checkedTrackColor = c.accent, checkedThumbColor = c.onAccent),
            modifier = Modifier.semantics { contentDescription = title }.then(if (tag != null) Modifier.testTag(tag) else Modifier),
        )
    }
}

@Composable
private fun SelectRow(title: String, note: String, select: @Composable () -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(start = 16.dp, end = 12.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, color = c.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            Text(note, color = c.muted, fontSize = 12.sp)
        }
        select()
    }
}

@Composable
private fun SettingsCard(state: DownloadsUiState, a: DownloadsActions) {
    val c = SbTheme.colors
    Column(
        Modifier
            .padding(start = SbDimens.screenPadding, end = SbDimens.screenPadding, top = 20.dp)
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(c.surface2),
    ) {
        SettingRow(
            "Download over Wi-Fi only",
            if (state.wifiOnly) "Mobile data is never used for downloads." else "Downloads may use mobile data.",
            state.wifiOnly, a.onWifi, DownloadsTags.WifiSwitch,
        )
        Divider()
        SettingRow(
            "Auto-download only while charging",
            "Rules run every 12 hours on Wi-Fi with the battery not low.",
            state.chargingOnly, a.onCharging,
        )
        Divider()
        SelectRow("Storage limit", "Downloads and rules never go over it.") {
            MusicSelect("Storage limit", CAP_OPTIONS, state.capBytes.takeIf { v -> CAP_OPTIONS.any { it.first == v } } ?: 0L, a.onCap)
        }
        Divider()
        SelectRow("Remove finished podcast episodes", "Only the copy on this phone is removed.") {
            MusicSelect("Remove finished podcast episodes", REMOVE_FINISHED_OPTIONS, state.removeFinished, a.onRemoveFinished)
        }
        if (state.externalAvailable) {
            Divider()
            SettingRow("Use external storage", "New downloads go to the SD card or second volume.", state.externalStorage, a.onExternal)
        }
    }
}

@Composable
private fun Divider() {
    Box(Modifier.padding(horizontal = 16.dp).fillMaxWidth().size(width = 1.dp, height = 1.dp).background(SbTheme.colors.border))
}

@Composable
private fun RowCover(row: DownloadRow) {
    SbCover(row.coverId, row.coverHash, row.title, CoverSize.Thumb, Modifier.size(52.dp), RoundedCornerShape(6.dp))
}

@Composable
private fun IconAction(icon: SbIcon, description: String, tint: androidx.compose.ui.graphics.Color, onClick: () -> Unit) {
    Box(
        Modifier.size(44.dp).clickable(role = Role.Button, onClick = onClick).semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) { SbIconView(icon, tint, size = 18.dp) }
}

@Composable
private fun ActiveRow(row: DownloadRow, wifiOnly: Boolean, a: DownloadsActions, onRemove: (DownloadRow) -> Unit) {
    val c = SbTheme.colors
    val s = row.status
    Row(
        Modifier.fillMaxWidth().padding(start = SbDimens.screenPadding, end = 4.dp, top = 8.dp, bottom = 8.dp).testTag(DownloadsTags.row(row.id)),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        RowCover(row)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(row.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (s.phase != DlPhase.Error) SbProgressBar(s.percent / 100f, height = 4.dp)
            Text(
                DownloadText.activeMeta(s, wifiOnly),
                color = if (s.phase == DlPhase.Error) c.dangerText else c.muted, fontSize = 12.sp,
            )
        }
        when {
            s.active -> IconAction(SbIcon.Close, "Cancel download of ${row.title}", c.text2) { a.onCancel(row.id) }
            else -> {
                if (s.retryable) {
                    Text(
                        if (s.phase == DlPhase.Paused) "Resume" else "Retry",
                        Modifier.heightIn(min = 44.dp).clickable(role = Role.Button) { a.onRetry(row.id) }.padding(horizontal = 8.dp, vertical = 12.dp),
                        color = c.accentText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
                    )
                }
                IconAction(SbIcon.Trash, "Remove ${row.title}", c.text2) { onRemove(row) }
            }
        }
    }
}

@Composable
private fun DoneRow(row: DownloadRow, a: DownloadsActions, onRemove: (DownloadRow) -> Unit) {
    val c = SbTheme.colors
    val s = row.status
    Row(
        Modifier.fillMaxWidth().padding(start = SbDimens.screenPadding, end = 4.dp, top = 8.dp, bottom = 8.dp).testTag(DownloadsTags.row(row.id)),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.clickable(role = Role.Button) { a.onOpen(row) }) { RowCover(row) }
        Column(Modifier.weight(1f).clickable(role = Role.Button) { a.onOpen(row) }, verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(row.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(row.meta(), color = c.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (s.gone) Text(DownloadText.GONE, color = c.warn, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            if (s.stale) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        DownloadText.note(s, if (row.kind == "album") "album" else "playlist"),
                        color = c.warn, fontSize = 12.sp, modifier = Modifier.weight(1f, fill = false),
                    )
                    Text(
                        "Update",
                        Modifier.heightIn(min = 32.dp).clickable(role = Role.Button) { a.onUpdate(row.id) },
                        color = c.accentText, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
                    )
                }
            }
        }
        IconAction(SbIcon.Trash, "Remove ${row.title}", c.text2) { onRemove(row) }
    }
}

@Composable
private fun RuleRow(rule: AutoRuleEntity, a: DownloadsActions) {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().padding(start = SbDimens.screenPadding, end = 4.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(rule.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(rule.summary(), color = c.muted, fontSize = 12.sp)
        }
        IconAction(SbIcon.Close, "Turn off the rule for ${rule.title}", c.text2) { a.onClearRule(rule.id) }
    }
}
