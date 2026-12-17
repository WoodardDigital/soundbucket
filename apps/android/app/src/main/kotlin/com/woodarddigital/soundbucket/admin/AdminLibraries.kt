package com.woodarddigital.soundbucket.admin

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LifecycleStartEffect
import com.woodarddigital.soundbucket.common.KitChoiceRow
import com.woodarddigital.soundbucket.common.KitConfirmDialog
import com.woodarddigital.soundbucket.common.KitFact
import com.woodarddigital.soundbucket.common.KitPill
import com.woodarddigital.soundbucket.common.KitSection
import com.woodarddigital.soundbucket.common.KitSwitchRow
import com.woodarddigital.soundbucket.common.SERMONS_HELP
import com.woodarddigital.soundbucket.common.KitTextAction
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.core.designsystem.timeAgo
import com.woodarddigital.soundbucket.core.model.AdminLibrary

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun LibrariesTab(state: AdminUiState, vm: AdminCommands) {
    val c = SbTheme.colors
    val overview = state.overview ?: return
    var renaming by remember { mutableStateOf<AdminLibrary?>(null) }
    var access by remember { mutableStateOf<AdminLibrary?>(null) }
    var abort by remember { mutableStateOf<String?>(null) }
    var fullRescan by remember { mutableStateOf<AdminLibrary?>(null) }
    var creating by remember { mutableStateOf(false) }
    val adminCount = overview.users.count { it.isAdmin }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (state.uploads?.readOnly == true) SbBanner("Storage is read-only: uploads and user libraries are off.", kind = SbBannerKind.Info)
        overview.libraries.forEach { lib ->
            val stats = overview.libraryStats[lib.id]
            val members = overview.grants[lib.id].orEmpty().size + adminCount
            KitSection(lib.name) {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    KitPill(libraryTypeLabel(lib.kind, lib.bookLayout))
                    lib.owner?.let { KitPill("Owned by ${it.username}") }
                }
                Text(lib.prefix, color = c.muted, fontSize = 12.sp, fontFamily = FontFamily.Monospace, modifier = Modifier.padding(top = 4.dp))
                Text("${stats?.itemCount ?: 0} items · $members members", color = c.text2, fontSize = 13.sp)
                if (lib.kind == "podcast") {
                    Text("Feeds are checked every hour.", color = c.muted, fontSize = 12.sp)
                } else {
                    Text(
                        stats?.lastScan?.let { "Last scan ${it.status} · ${timeAgo(it.at)}" } ?: "Not scanned yet",
                        color = c.muted, fontSize = 12.sp,
                    )
                }
                lib.purge?.let { p ->
                    Text(
                        if (p.state == "running") "Deleting files…"
                        else "Deleting files didn't finish: ${p.remaining.objects} left (${formatBytes(p.remaining.bytes)}). Delete again to retry.",
                        color = c.dangerText, fontSize = 12.sp,
                    )
                }
                Text("Type: ${libraryTypeLabel(lib.kind, lib.bookLayout)} (set when the library was created)", color = c.muted, fontSize = 12.sp, modifier = Modifier.testTag("${AdminTags.LibraryType}_${lib.id}"))
                // Wraps on narrow phones: five actions do not fit one row at 360dp.
                FlowRow(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    KitTextAction("Rename", { renaming = lib })
                    KitTextAction("Access", { access = lib })
                    if (lib.kind != "podcast") KitTextAction("Rescan", { vm.rescan(lib.id) })
                    if (lib.kind != "podcast") KitTextAction("Full rescan", { fullRescan = lib }, Modifier.testTag("${AdminTags.FullRescan}_${lib.id}"))
                    KitTextAction("Delete", { vm.openRemoval(lib.id, lib.name) }, Modifier.testTag("${AdminTags.DeleteLibrary}_${lib.id}"), danger = true)
                }
            }
        }
        if (overview.libraries.isEmpty()) Text("No libraries yet.", color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(horizontal = 16.dp))
        KitTextAction("New library", { creating = true }, Modifier.padding(horizontal = 16.dp))

        KitSection("Uploads in progress") {
            val uploads = state.uploads?.uploads.orEmpty()
            if (uploads.isEmpty()) Text("No uploads in progress.", color = c.muted, fontSize = 13.sp)
            uploads.forEach { u ->
                Column(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
                    Text("${u.user.username} → ${u.libraryName}", color = c.text, fontSize = 14.sp)
                    Text("${u.files.size} files · ${formatBytes(u.declaredBytes)} · last activity ${timeAgo(u.updatedAt)}", color = c.muted, fontSize = 12.sp)
                    KitTextAction("Abort", { abort = u.id }, danger = true)
                }
            }
        }
    }
    renaming?.let { lib -> RenameDialog(lib, state, vm) { renaming = null } }
    access?.let { lib -> AccessDialog(lib, state, vm) { access = null } }
    if (creating) NewLibraryDialog(state, vm) { creating = false }
    fullRescan?.let { lib ->
        KitConfirmDialog(
            "Rescan every file?",
            "A full rescan re-reads every file in ${lib.name}, not just the ones that changed. It can take a while on a big library. Item ids, listening progress and downloads are kept.",
            "Start full rescan", { vm.rescan(lib.id, true); fullRescan = null }, { fullRescan = null },
        )
    }
    abort?.let { id ->
        AdminConfirm("Abort this upload?", "It stops and its unfinished files are discarded. Files already added stay.", "Abort", { vm.abortUpload(id) }, { abort = null })
    }
}

@Composable
private fun RenameDialog(lib: AdminLibrary, state: AdminUiState, vm: AdminCommands, onClose: () -> Unit) {
    var name by remember(lib.id) { mutableStateOf(lib.name) }
    KitConfirmDialog("Rename library", "The bucket folder doesn't change.", "Rename", { vm.renameLibrary(lib.id, name, onClose) }, onClose, confirmEnabled = name.isNotBlank() && name != lib.name && !state.busy) {
        SbTextField("Name", name, { name = it.take(100) })
        state.dialogError?.let { SbErrorBanner(it) }
    }
}

@Composable
private fun NewLibraryDialog(state: AdminUiState, vm: AdminCommands, onClose: () -> Unit) {
    var name by remember { mutableStateOf("") }
    var kind by remember { mutableStateOf("book") }
    var prefix by remember { mutableStateOf("") }
    KitConfirmDialog(
        "New library", "Points SoundBucket at a folder in the media bucket. Nothing is written to it.", "Create",
        { vm.createLibrary(name, kind, prefix, onClose) }, onClose, confirmEnabled = name.isNotBlank() && prefix.isNotBlank() && !state.busy,
    ) {
        SbTextField("Name", name, { name = it.take(100) })
        KitChoiceRow("Type (can't be changed later)", listOf("book" to "Audiobooks", "sermon" to "Sermons", "music" to "Music", "podcast" to "Podcasts"), kind, { kind = it ?: kind })
        if (kind == "sermon") Text(SERMONS_HELP, color = SbTheme.colors.muted, fontSize = 12.sp)
        SbTextField("Bucket folder", prefix, { prefix = it }, mono = true, placeholder = "books/classics/")
        state.dialogError?.let { SbErrorBanner(it) }
    }
}

/** Who can open a library: the grants, with Remove, and a way to add a person as a listener. */
@Composable
private fun AccessDialog(lib: AdminLibrary, state: AdminUiState, vm: AdminCommands, onClose: () -> Unit) {
    val overview = state.overview ?: return
    val grants = overview.grants[lib.id].orEmpty()
    val others = overview.users.filter { u -> !u.isAdmin && grants.none { it.userId == u.id } }
    KitConfirmDialog("Who can open ${lib.name}", "Admins can always open every library.", "Done", onClose, onClose, dismissLabel = "Close") {
        grants.forEach { g ->
            val user = overview.users.firstOrNull { it.id == g.userId }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Column(Modifier.weight(1f)) {
                    Text(user?.shownName ?: g.userId, color = SbTheme.colors.text, fontSize = 14.sp)
                    Text(accessOf(g.role).label + if (g.canDownload) "" else " · no downloads", color = SbTheme.colors.muted, fontSize = 12.sp)
                }
                KitTextAction("Remove", { vm.removeGrant(lib.id, g.userId) }, danger = true)
            }
        }
        if (grants.isEmpty()) Text("Nobody else has access yet.", color = SbTheme.colors.muted, fontSize = 13.sp)
        if (others.isNotEmpty()) {
            KitChoiceRow(
                "Add a listener", others.map { it.id to it.shownName }, null,
                { id -> id?.let { vm.setGrant(lib.id, it, "listener", true, false) } },
            )
        }
        state.dialogError?.let { SbErrorBanner(it) }
    }
}

/**
 * The delete sheet (the web's DeleteLibrarySheet): what a delete would do, then "Remove from SoundBucket" (rows only) or
 * "Delete files too" (the purge, with its progress). Both need the library's name typed; the purge also needs "I
 * understand", and "Delete files too" says why it is off when it is.
 */
@Composable
internal fun DeleteLibraryDialog(ui: RemovalUi, vm: AdminCommands) {
    var typed by remember(ui.libraryId) { mutableStateOf("") }
    var understood by remember(ui.libraryId) { mutableStateOf(false) }
    var withFiles by remember(ui.libraryId) { mutableStateOf(false) }
    val removal = ui.removal
    val nameOk = typed.trim() == ui.name
    val blocked = removal?.let { purgeBlockedText(it.purge.reason, it.purge.uploadsActive) ?: if (!it.purge.available) "Files can't be deleted from here" else null }
    val running = ui.progress?.state == "running"
    val failed = ui.progress?.state == "purge_failed"
    // The purge is polled only while this sheet is on screen and the app is started (not in the background).
    LifecycleStartEffect(ui.libraryId) {
        vm.setRemovalVisible(true)
        onStopOrDispose { vm.setRemovalVisible(false) }
    }
    KitConfirmDialog(
        "Delete ${ui.name}?",
        removalIntro(removal),
        if (withFiles) "Delete files too" else "Remove from SoundBucket",
        { if (withFiles) vm.purgeLibrary() else vm.removeLibrary() },
        { vm.closeRemoval() },
        destructive = true, dismissLabel = if (running) "Close" else "Keep it",
        confirmEnabled = removal != null && nameOk && !ui.busy && !running && (!withFiles || (understood && blocked == null)),
    ) {
        when {
            ui.loading -> Text("Checking storage…", color = SbTheme.colors.muted, fontSize = 13.sp)
            removal != null -> {
                removal.warnings.forEach { SbBanner(it) }
                KitChoiceRow(
                    "What to delete", listOf("rows" to "Remove from SoundBucket", "files" to "Delete files too"), if (withFiles) "files" else "rows",
                    { withFiles = it == "files" },
                )
                if (withFiles) {
                    Text(
                        blocked ?: "Permanently deletes ${removal.purge.objects} files (${formatBytes(removal.purge.bytes)}) SoundBucket knows about in this library, then removes it.",
                        color = if (blocked != null) SbTheme.colors.dangerText else SbTheme.colors.text2, fontSize = 13.sp,
                    )
                } else {
                    Text(
                        if (removal.library.owned) "The files stay in the bucket and still count against their owner." else "The files stay in the bucket.",
                        color = SbTheme.colors.text2, fontSize = 13.sp,
                    )
                }
                if (failed || removal.state?.state == "purge_failed") {
                    SbBanner("Some files couldn't be deleted, so the library was kept. You can retry.", kind = SbBannerKind.Error)
                }
                SbTextField("Type \"${ui.name}\" to confirm", typed, { typed = it })
                if (withFiles) KitSwitchRow("I understand this can't be undone", null, understood, { understood = it })
            }
        }
        ui.progress?.takeIf { running || failed }?.let { p ->
            Text("Deleting files: ${p.deleted.objects} of ${p.total.objects} (${formatBytes(p.deleted.bytes)} of ${formatBytes(p.total.bytes)})", color = SbTheme.colors.text2, fontSize = 13.sp)
            SbProgressBar(if (p.total.objects > 0) p.deleted.objects.toFloat() / p.total.objects else 0f)
            if (failed) Text("${p.remaining.objects} files (${formatBytes(p.remaining.bytes)}) are still in storage.", color = SbTheme.colors.dangerText, fontSize = 12.sp)
        }
        ui.error?.let { SbErrorBanner(it) }
    }
}

private fun removalIntro(removal: com.woodarddigital.soundbucket.core.model.LibraryRemoval?): String =
    if (removal?.library?.owned == true) "This library belongs to a person, not to the admins. Choose what happens to it." else "Choose what happens to this library."
