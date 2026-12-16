package com.woodarddigital.soundbucket.upload

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.common.KitChoiceRow
import com.woodarddigital.soundbucket.common.KitConfirmDialog
import com.woodarddigital.soundbucket.common.KitSection
import com.woodarddigital.soundbucket.common.KitTextAction
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbProgressBar
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.core.designsystem.timeAgo
import com.woodarddigital.soundbucket.core.model.UploadSession
import com.woodarddigital.soundbucket.core.upload.RunPhase
import com.woodarddigital.soundbucket.core.upload.UploadRules
import com.woodarddigital.soundbucket.core.upload.UploadRunState
import com.woodarddigital.soundbucket.drive.uploadReasonText
import com.woodarddigital.soundbucket.library.UploadRow

object UploadTags {
    const val Choose = "upload_choose"
    const val Start = "upload_start"
    const val Off = "upload_off"
    const val NewLibrary = "upload_new_library"
    fun run(id: String) = "upload_run_$id"
    fun uploaded(id: String) = "uploaded_$id"
    fun resume(id: String) = "upload_resume_$id"
}

class UploadActions(
    val onBack: () -> Unit = {},
    val onChoose: () -> Unit = {},
    val onSelectLibrary: (String) -> Unit = {},
    val onForm: (UploadForm) -> Unit = {},
    val onRemove: (String) -> Unit = {},
    val onStart: () -> Unit = {},
    val onResume: (String) -> Unit = {},
    val onResumeChoose: (UploadSession) -> Unit = {},
    val onDiscard: (String) -> Unit = {},
    val onDismissRun: (String) -> Unit = {},
    val onDeleteUploaded: (String) -> Unit = {},
    val onCreateLibrary: (String, String, () -> Unit) -> Unit = { _, _, _ -> },
    val onReconnectDrive: () -> Unit = {},
    val onMessageShown: () -> Unit = {},
)

@Composable
fun UploadScreen(onBack: () -> Unit, onDrive: () -> Unit, vm: UploadViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    fun keep(uris: List<Uri>): List<String> {
        uris.forEach { runCatching { context.contentResolver.takePersistableUriPermission(it, Intent.FLAG_GRANT_READ_URI_PERMISSION) } }
        return uris.map { it.toString() }
    }
    var resuming by remember { mutableStateOf<UploadSession?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        val target = resuming
        resuming = null
        if (uris.isNotEmpty()) if (target != null) vm.resumeWith(target, keep(uris)) else vm.onPicked(keep(uris))
    }
    val actions = UploadActions(
        onBack, { picker.launch(UploadRules.PICKER_MIME_TYPES) }, vm::selectLibrary, vm::setForm, vm::removePicked, vm::start, vm::resume,
        { resuming = it; picker.launch(UploadRules.PICKER_MIME_TYPES) }, vm::discard, vm::dismissRun, vm::deleteUploaded, vm::createLibrary, onDrive, vm::messageShown,
    )
    UploadContent(state, actions)
}

@Composable
fun UploadContent(state: UploadUiState, actions: UploadActions, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.message) { state.message?.let { snackbar.showSnackbar(it); actions.onMessageShown() } }
    var creating by remember { mutableStateOf(false) }
    var removing by remember { mutableStateOf<String?>(null) }
    SbScreenScaffold("Upload", modifier, onBack = actions.onBack) {
        if (!state.loaded) { SbLoading(); return@SbScreenScaffold }
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            when {
                state.offText != null -> SbEmptyState("Uploads are turned off.", state.offText, Modifier.testTag(UploadTags.Off))
                state.row == UploadRow.Hidden -> SbEmptyState("No libraries to upload to", "You don't have storage allowance yet. Ask an admin.")
                else -> {
                    if (state.offline) SbBanner("You're offline. Uploads need a connection.", kind = SbBannerKind.Offline)
                    state.error?.let { Box16 { SbErrorBanner(it) } }
                    state.unfinished.forEach { UnfinishedCard(it, actions) }
                    if (state.libraries.isEmpty()) {
                        SbEmptyState("No libraries to upload to", if (state.canCreateLibraries) "Make a library of your own to start." else "You don't have storage allowance yet. Ask an admin.")
                    } else {
                        KitSection("Upload to") {
                            KitChoiceRow(
                                "Library", state.libraries.map { it.id to ("${it.name} (${if (it.isSermons) "sermons" else if (it.kind == "book") "audiobooks" else "music"})" + if (it.storageType == "gdrive") " · Google Drive" else "") },
                                state.selectedLibraryId, { it?.let(actions.onSelectLibrary) },
                            )
                            Text(hintFor(state), color = c.muted, fontSize = 12.sp)
                        }
                    }
                    if (state.canCreateLibraries) KitTextAction("New library", { creating = true }, Modifier.padding(horizontal = 16.dp).testTag(UploadTags.NewLibrary))
                    state.driveBlockedReason?.let { reason ->
                        KitSection("Uploads are off for this library") {
                            Text(uploadReasonText(reason), color = c.text2, fontSize = 14.sp)
                            KitTextAction("Open Google Drive", actions.onReconnectDrive)
                        }
                    }
                    if (state.selected != null && state.driveBlockedReason == null) PickSection(state, actions) { removing = it }
                    state.runs.forEach { RunCard(it, actions) }
                    YourUploads(state, actions) { removing = "group:$it" }
                    Text("Files are checked, filed and scanned automatically. New items appear after the scan.", color = c.muted, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 16.dp))
                }
            }
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
        if (creating) NewLibraryDialog(state, actions) { creating = false }
        removing?.takeIf { it.startsWith("group:") }?.let { key ->
            val id = key.removePrefix("group:")
            val g = state.uploaded.firstOrNull { it.id == id }
            KitConfirmDialog(
                "Remove from the library?", "This deletes the files from storage and frees ${formatBytes(g?.bytes ?: 0)}. Listening progress stays, and playlist entries show as unavailable.",
                "Remove", { actions.onDeleteUploaded(id); removing = null }, { removing = null }, destructive = true,
            )
        }
    }
}

private fun hintFor(state: UploadUiState): String = when {
    state.selected?.storageType == "gdrive" -> "Saves to your Google Drive (uses your Google storage)."
    state.selected?.isSermons == true -> "Sermons: one message per upload."
    state.selected?.kind == "book" -> "Audiobooks: one book per upload."
    else -> "Music: songs are filed by their tags."
}

@Composable
private fun Box16(content: @Composable () -> Unit) = Column(Modifier.padding(horizontal = 16.dp)) { content() }

@Composable
private fun PickSection(state: UploadUiState, actions: UploadActions, onRemoveFile: (String) -> Unit) {
    val c = SbTheme.colors
    val form = state.form
    KitSection("Files") {
        SbSecondaryButton("Choose files", actions.onChoose, Modifier.testTag(UploadTags.Choose))
        if (state.chunkMb > 0) Text("Large files are sent in chunks of ${state.chunkMb} MB, so they get through proxies.", color = c.muted, fontSize = 12.sp, modifier = Modifier.padding(top = 6.dp))
        state.picked.forEachIndexed { i, f ->
            Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(f.name, color = c.text, fontSize = 14.sp, maxLines = 1, modifier = Modifier.weight(1f))
                    Text(formatBytes(f.size), color = c.muted, fontSize = 12.sp)
                    KitTextAction("Remove", { actions.onRemove(f.uri) })
                }
                state.perFileErrors.getOrNull(i)?.let { Text(it, color = c.dangerText, fontSize = 12.sp) }
            }
        }
        state.generalError?.let { SbErrorBanner(it) }
        if (state.picked.isNotEmpty()) {
            if (state.kind == "book") {
                SbTextField("Title", form.title, { actions.onForm(form.copy(title = it)) })
                SbTextField("Author", form.author, { actions.onForm(form.copy(author = it)) })
                SbTextField("Series", form.series, { actions.onForm(form.copy(series = it)) })
                SbTextField("Number in series", form.sequence, { actions.onForm(form.copy(sequence = it.take(20))) }, keyboardType = KeyboardType.Decimal)
                SbTextField("Narrator", form.narrator, { actions.onForm(form.copy(narrator = it)) })
                SbTextField("Year", form.year, { actions.onForm(form.copy(year = it.take(4))) }, keyboardType = KeyboardType.Number)
                Text("One audiobook per upload. Choose all its parts together. A cover image named cover is used as its cover.", color = c.muted, fontSize = 12.sp)
            } else {
                SbTextField("Artist", form.artist, { actions.onForm(form.copy(artist = it)) })
                SbTextField("Album", form.album, { actions.onForm(form.copy(album = it)) }, supporting = "Only needed for files without tags.")
            }
        }
        SbPrimaryButton("Start upload", actions.onStart, Modifier.padding(top = 8.dp).testTag(UploadTags.Start), enabled = state.canStart, loading = state.busy)
    }
}

@Composable
private fun UnfinishedCard(u: UnfinishedUpload, actions: UploadActions) {
    val c = SbTheme.colors
    KitSection("Unfinished upload") {
        Text("${u.label} · ${u.sentParts} of ${u.totalParts} chunks sent", color = c.text, fontSize = 14.sp)
        Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            if (u.canResume) KitTextAction("Carry on", { actions.onResume(u.session.id) }, Modifier.testTag(UploadTags.resume(u.session.id)))
            else KitTextAction("Choose the files again", { actions.onResumeChoose(u.session) }, Modifier.testTag(UploadTags.resume(u.session.id)))
            KitTextAction("Discard", { actions.onDiscard(u.session.id) }, danger = true)
        }
    }
}

@Composable
private fun RunCard(run: UploadRunState, actions: UploadActions) {
    val c = SbTheme.colors
    KitSection(run.label.ifBlank { "Upload" }, Modifier.testTag(UploadTags.run(run.sessionId))) {
        Text(runStatusText(run), color = if (run.phase == RunPhase.Problem) c.dangerText else c.text2, fontSize = 14.sp)
        if (run.phase == RunPhase.Sending || run.phase == RunPhase.Paused) {
            SbProgressBar(run.fraction, Modifier.padding(top = 6.dp))
            Text("${formatBytes(run.sentBytes)} of ${formatBytes(run.totalBytes)}${run.fileName?.let { " · $it" } ?: ""}", color = c.muted, fontSize = 12.sp)
        }
        run.failedFiles.values.forEach { Text(it, color = c.dangerText, fontSize = 12.sp) }
        Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            if (run.phase == RunPhase.Problem || run.phase == RunPhase.Paused) KitTextAction("Try again", { actions.onResume(run.sessionId) })
            if (!run.active) KitTextAction("Dismiss", { actions.onDismissRun(run.sessionId) })
            if (run.phase != RunPhase.Done) KitTextAction("Discard", { actions.onDiscard(run.sessionId) }, danger = true)
        }
    }
}

fun runStatusText(run: UploadRunState): String = when (run.phase) {
    RunPhase.Waiting -> "Starting"
    RunPhase.Sending -> "Uploading"
    RunPhase.Paused -> run.message ?: "Paused, waiting for a connection"
    RunPhase.Checking -> "Checking files and scanning the library"
    RunPhase.Done -> "Done"
    RunPhase.Problem -> run.message ?: "Needs attention"
}

@Composable
private fun YourUploads(state: UploadUiState, actions: UploadActions, onAsk: (String) -> Unit) {
    val c = SbTheme.colors
    KitSection("Your uploads") {
        if (state.uploaded.isEmpty()) Text("Nothing uploaded yet.", color = c.muted, fontSize = 13.sp)
        state.uploaded.forEach { g ->
            Column(Modifier.fillMaxWidth().padding(vertical = 6.dp).testTag(UploadTags.uploaded(g.id))) {
                Text(g.folder.ifBlank { g.title }, color = c.text, fontSize = 14.sp)
                Text(listOfNotNull("${g.files} files", formatBytes(g.bytes), timeAgo(g.uploadedAt), g.uploader?.name?.let { "by $it" }).joinToString(" · "), color = c.muted, fontSize = 12.sp)
                if (g.canDelete) KitTextAction("Remove", { onAsk(g.id) }, danger = true)
            }
        }
    }
}

@Composable
private fun NewLibraryDialog(state: UploadUiState, actions: UploadActions, onClose: () -> Unit) {
    var name by remember { mutableStateOf("") }
    var kind by remember { mutableStateOf("music") }
    KitConfirmDialog("New library", "A library of your own to upload into.", "Create", { actions.onCreateLibrary(name, kind, onClose) }, onClose, confirmEnabled = name.isNotBlank() && !state.busy) {
        SbTextField("Name", name, { name = it.take(100) })
        KitChoiceRow("Type (can't be changed later)", listOf("book" to "Audiobooks", "sermon" to "Sermons", "music" to "Music"), kind, { kind = it ?: kind })
        state.error?.let { SbErrorBanner(it) }
    }
}
