package com.woodarddigital.soundbucket.podcasts

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.woodarddigital.soundbucket.common.KitChoiceRow
import com.woodarddigital.soundbucket.core.data.Online
import com.woodarddigital.soundbucket.core.designsystem.SbCover
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.model.DiscoverResult
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.PodcastCapabilities
import com.woodarddigital.soundbucket.core.model.PodcastDetail
import com.woodarddigital.soundbucket.core.model.YoutubeResolved
import com.woodarddigital.soundbucket.core.network.CoverSize
import com.woodarddigital.soundbucket.music.LocalLibraryUi
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Test tags of the podcast sheets. */
object PodcastSheetTags {
    const val FeedUrl = "add_feed_url"
    const val Search = "add_search"
    const val Submit = "add_submit"
    const val ModeSave = "mode_save"
    const val RemoveConfirm = "remove_confirm"
    const val DeleteCopies = "remove_delete_copies"
    const val OpenExisting = "add_open_existing"
    const val SourceChoice = "add_source"
    const val YoutubeInput = "add_youtube_input"
    const val YoutubeLookup = "add_youtube_lookup"
    const val YoutubeSubmit = "add_youtube_submit"
    const val YoutubeShorts = "add_youtube_shorts"
    const val YoutubeAlreadyAdded = "add_youtube_already_added"
    const val YoutubeOpenExisting = "add_youtube_open_existing"
    fun result(feedUrl: String) = "discover_$feedUrl"
}

/** Stream or "Save episodes to storage", with retention, keep video and backfill. Shared by Add and Change. */
@Composable
fun StorageControls(
    draft: StorageDraft,
    onChange: (StorageDraft) -> Unit,
    preserveAllowed: Boolean,
    preserveBlocked: String?,
    storage: PodcastStorage = PodcastStorage(PodcastStorageWhere.Server, preserveAllowed, preserveBlocked),
    modifier: Modifier = Modifier,
) {
    val c = SbTheme.colors
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("Episodes", color = c.text2, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        ModeOption("Stream (default)", PodcastDetailText.StreamHelp, selected = !draft.preserve, enabled = true) { onChange(draft.copy(preserve = false)) }
        ModeOption(
            storage.saveLabel,
            if (!preserveAllowed) (preserveBlocked ?: READ_ONLY_TEXT) else storage.preserveHelp,
            selected = draft.preserve, enabled = preserveAllowed,
        ) { onChange(draft.copy(preserve = true)) }
        if (draft.preserve && preserveAllowed) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RetentionChoice.entries.forEach { k ->
                    val on = draft.retention == k
                    Text(
                        k.label, color = if (on) c.onAccent else c.text2, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
                        modifier = Modifier
                            .background(if (on) c.accent else c.chip, RoundedCornerShape(50))
                            .clickable(role = Role.RadioButton) { onChange(draft.copy(retention = k)) }
                            .semantics { selected = on }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                    )
                }
            }
            val range = draft.retention.range
            if (range != null) {
                val valueOk = retentionValid(draft.retention, draft.retentionValue.trim().toIntOrNull())
                SbTextField(
                    if (draft.retention == RetentionChoice.LastN) "Episodes to keep" else "Days to keep",
                    draft.retentionValue, { onChange(draft.copy(retentionValue = it.filter(Char::isDigit).take(4))) },
                    keyboardType = KeyboardType.Number,
                    supporting = if (!valueOk) "Enter a number from ${range.first} to ${range.last}." else null,
                )
            }
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Checkbox) { onChange(draft.copy(keepVideo = !draft.keepVideo)) },
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                androidx.compose.material3.Checkbox(draft.keepVideo, { onChange(draft.copy(keepVideo = it)) })
                Column {
                    Text("Keep video", color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                    Text("Larger files. Off keeps audio only.", color = c.muted, fontSize = 12.sp)
                }
            }
            SbTextField(
                "Also keep the latest N existing episodes", draft.backfill, { onChange(draft.copy(backfill = it.filter(Char::isDigit).take(3))) },
                keyboardType = KeyboardType.Number,
            )
        }
    }
}

@Composable
private fun ModeOption(label: String, help: String, selected: Boolean, enabled: Boolean, onClick: () -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier
            .fillMaxWidth()
            .border(1.dp, if (selected) c.accent else c.border, RoundedCornerShape(10.dp))
            .clickable(enabled = enabled, role = Role.RadioButton, onClick = onClick)
            .semantics { this.selected = selected }
            .padding(12.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        androidx.compose.foundation.layout.Box(Modifier.size(20.dp).border(2.dp, if (selected) c.accent else c.borderStrong, CircleShape), contentAlignment = Alignment.Center) {
            if (selected) androidx.compose.foundation.layout.Box(Modifier.size(10.dp).background(c.accent, CircleShape))
        }
        Column(Modifier.weight(1f)) {
            Text(label, color = if (enabled) c.text else c.dim, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            Text(help, color = c.muted, fontSize = 12.sp, lineHeight = 17.sp)
        }
    }
}

/** Add a podcast: type or paste an RSS address, or search the directory (the server looks it up). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AddPodcastSheet(capabilities: PodcastCapabilities, onDismiss: () -> Unit, onAdded: (String) -> Unit, onOpenExisting: (String) -> Unit = onAdded) {
    val c = SbTheme.colors
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = androidx.compose.material3.rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = c.surface2,
        contentColor = c.text,
    ) {
        AddPodcastContent(capabilities, onAdded = { onAdded(it); onDismiss() }, onOpenExisting = { onOpenExisting(it); onDismiss() })
    }
}

@Composable
fun AddPodcastContent(
    capabilities: PodcastCapabilities,
    onAdded: (String) -> Unit,
    onOpenExisting: (String) -> Unit,
    modifier: Modifier = Modifier,
    initialResults: List<DiscoverResult> = emptyList(),
) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    val scope = rememberCoroutineScope()
    val libraries by remember(ui) { ui.podcastLibraries }.collectAsState(emptyList())
    var libraryId by remember { mutableStateOf("") }
    var url by remember { mutableStateOf("") }
    var query by remember { mutableStateOf("") }
    var results by remember { mutableStateOf(initialResults) }
    var searching by remember { mutableStateOf(false) }
    var searchError by remember { mutableStateOf<String?>(null) }
    var picked by remember { mutableStateOf<String?>(null) }
    var draft by remember { mutableStateOf(StorageDraft()) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var existing by remember { mutableStateOf<String?>(null) }
    val library = libraries.firstOrNull { it.id == libraryId } ?: libraries.firstOrNull()
    val offline by ui.offline.collectAsState()
    // "YouTube channel or playlist" is offered only while the server says YouTube is on (and the sheet itself is only
    // reachable by people who may add podcasts).
    var youtubeOn by remember { mutableStateOf(false) }
    var source by remember { mutableStateOf(AddSource.Rss) }
    LaunchedEffect(offline) {
        if (!offline) (runCatching { ui.online.youtubeEnabled() }.getOrNull() as? Online.Ok)?.let { youtubeOn = it.value }
        if (!youtubeOn) source = AddSource.Rss
    }

    // Typed search: 400 ms after the last key, at least 2 characters, no artwork is ever fetched for a result.
    LaunchedEffect(query) {
        searchError = null
        val q = query.trim()
        if (q.length < 2) { results = emptyList(); searching = false; return@LaunchedEffect }
        searching = true
        delay(400)
        when (val r = ui.online.discoverPodcasts(q)) {
            is Online.Ok -> results = r.value
            else -> { results = emptyList(); searchError = discoverFailureText(r) }
        }
        searching = false
    }

    val storageFor = podcastStorageFor(library, capabilities)
    val valid = url.isNotBlank() && library != null && draft.valid
    fun submit() {
        val lib = library ?: return
        if (busy || !valid) return
        busy = true; error = null; existing = null
        scope.launch {
            val r = ui.online.createPodcast(draft.toCreate(lib.id, url, storageFor.allowed))
            busy = false
            when (r) {
                is Online.Ok -> onAdded(r.value.id)
                is Online.Failed -> { error = podcastFailureText(r); if (r.code == "already_subscribed") existing = r.podcastId }
                Online.Offline -> error = podcastFailureText(r)
            }
        }
    }

    Column(
        modifier.fillMaxWidth().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("Add podcast", color = c.text, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
        if (libraries.size > 1) {
            Text("Library", color = c.text2, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            com.woodarddigital.soundbucket.music.MusicSelect("Library", libraries.map { it.id to it.name }, library?.id.orEmpty(), { libraryId = it })
        }
        if (youtubeOn) {
            KitChoiceRow(
                "Source", AddSource.entries.map { it.name to it.label }, source.name,
                { v -> AddSource.entries.firstOrNull { it.name == v }?.let { source = it; error = null; existing = null } },
                tag = PodcastSheetTags.SourceChoice,
            )
        }
        if (source == AddSource.Youtube && youtubeOn) {
            YoutubeAddSection(library, storageFor, offline, onAdded, onOpenExisting)
            return@Column
        }
        SbTextField(
            "RSS feed URL", url, { url = it; picked = null; error = null }, Modifier.testTag(PodcastSheetTags.FeedUrl),
            placeholder = "https://example.com/feed.xml", keyboardType = KeyboardType.Uri,
            imeAction = androidx.compose.ui.text.input.ImeAction.Go, onImeAction = ::submit,
        )
        error?.let {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(it, color = c.dangerText, fontSize = 13.sp, modifier = Modifier.weight(1f, fill = false))
                existing?.let { id -> Text("Open it", color = c.accentText, fontSize = 13.sp, fontWeight = FontWeight.Bold, modifier = Modifier.clickable(role = Role.Button) { onOpenExisting(id) }.padding(8.dp).testTag(PodcastSheetTags.OpenExisting)) }
            }
        }
        if (capabilities.discovery) {
            Text("or", color = c.muted, fontSize = 13.sp)
            SbTextField("Search for a show", query, { query = it.take(100) }, Modifier.testTag(PodcastSheetTags.Search), placeholder = "Show name or topic")
            if (searching) Text("Searching…", color = c.muted, fontSize = 13.sp)
            searchError?.let { Text(it, color = c.dangerText, fontSize = 13.sp) }
            results.forEach { r ->
                val on = picked == r.feedUrl
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 56.dp)
                        .border(1.dp, if (on) c.accent else c.border, RoundedCornerShape(10.dp))
                        .clickable(role = Role.Button) { picked = r.feedUrl; url = r.feedUrl; error = null }
                        .padding(10.dp)
                        .testTag(PodcastSheetTags.result(r.feedUrl)),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    // No artwork is fetched for a search result; the cover comes from the feed once the show is added.
                    SbCover(r.itunesId ?: r.feedUrl, null, r.title, CoverSize.Thumb, Modifier.size(40.dp), RoundedCornerShape(6.dp))
                    Column(Modifier.weight(1f)) {
                        Text(r.title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                        val sub = (r.author ?: "") + (r.episodeCount?.takeIf { it > 0 }?.let { " · $it episodes" } ?: "")
                        if (sub.isNotBlank()) Text(sub, color = c.muted, fontSize = 12.sp, maxLines = 1)
                    }
                }
            }
        }
        StorageControls(draft, { draft = it }, storageFor.allowed, storageFor.blocked, storageFor)
        SbPrimaryButton(if (busy) "Adding…" else "Add podcast", ::submit, Modifier.testTag(PodcastSheetTags.Submit), enabled = valid && !offline, loading = busy)
        if (offline) Text("You're offline", color = c.muted, fontSize = 12.sp)
    }
}

/** Where an added podcast comes from. */
enum class AddSource(val label: String) {
    Rss("RSS feed"),
    Youtube("YouTube channel or playlist"),
}

/**
 * The YouTube half of the add sheet (spec 9.2 and 9.9): paste a channel or playlist link or an @handle, let the server
 * look it up (nothing is downloaded yet), then pick the options and add. The app never parses the link itself, and all the
 * calls go through [LibraryOnline].
 */
@Composable
private fun YoutubeAddSection(
    library: MeLibrary?,
    storage: PodcastStorage,
    offline: Boolean,
    onAdded: (String) -> Unit,
    onOpenExisting: (String) -> Unit,
) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    val scope = rememberCoroutineScope()
    var input by remember { mutableStateOf("") }
    var found by remember { mutableStateOf<YoutubeResolved?>(null) }
    var draft by remember { mutableStateOf(YoutubeDraft()) }
    var looking by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var existing by remember { mutableStateOf<String?>(null) }
    val failure = "Couldn't find a channel or playlist there. Check the link and try again."

    fun lookup() {
        if (looking || input.isBlank()) return
        looking = true; error = null; existing = null; found = null
        scope.launch {
            val r = ui.online.resolveYoutube(input, library?.id)
            looking = false
            when (r) {
                is Online.Ok -> found = r.value
                else -> error = podcastFailureText(r, failure)
            }
        }
    }

    fun submit() {
        val lib = library ?: return
        val source = found ?: return
        if (busy || !draft.valid) return
        busy = true; error = null; existing = null
        scope.launch {
            val r = ui.online.createYoutubePodcast(draft.toCreate(lib.id, source))
            busy = false
            when (r) {
                is Online.Ok -> onAdded(r.value.id)
                is Online.Failed -> { error = podcastFailureText(r); if (r.code == "already_subscribed") existing = r.podcastId }
                Online.Offline -> error = podcastFailureText(r)
            }
        }
    }

    SbTextField(
        "Channel or playlist", input, { input = it.take(300); found = null; error = null }, Modifier.testTag(PodcastSheetTags.YoutubeInput),
        placeholder = "youtube.com/@name, a playlist link or @name", keyboardType = KeyboardType.Uri,
        imeAction = androidx.compose.ui.text.input.ImeAction.Go, onImeAction = ::lookup,
    )
    error?.let {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(it, color = c.dangerText, fontSize = 13.sp, modifier = Modifier.weight(1f, fill = false))
            existing?.let { id -> Text("Open it", color = c.accentText, fontSize = 13.sp, fontWeight = FontWeight.Bold, modifier = Modifier.clickable(role = Role.Button) { onOpenExisting(id) }.padding(8.dp).testTag(PodcastSheetTags.OpenExisting)) }
        }
    }
    val source = found
    if (source == null) {
        SbPrimaryButton(if (looking) "Looking…" else "Look up", ::lookup, Modifier.testTag(PodcastSheetTags.YoutubeLookup), enabled = input.isNotBlank() && !offline, loading = looking)
        if (offline) Text("You're offline", color = c.muted, fontSize = 12.sp)
        return
    }
    Column(
        Modifier.fillMaxWidth().border(1.dp, c.border, RoundedCornerShape(10.dp)).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(source.displayName.ifBlank { source.id }, color = c.text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 2)
        Text(if (source.kind == "playlist") "YouTube playlist" else "YouTube channel", color = c.muted, fontSize = 12.sp)
        if (source.alreadyAdded) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Already added", color = c.accentText, fontSize = 13.sp, fontWeight = FontWeight.Bold, modifier = Modifier.testTag(PodcastSheetTags.YoutubeAlreadyAdded))
                source.podcastId?.let { id -> Text("Open it", color = c.accentText, fontSize = 13.sp, fontWeight = FontWeight.Bold, modifier = Modifier.clickable(role = Role.Button) { onOpenExisting(id) }.padding(8.dp).testTag(PodcastSheetTags.YoutubeOpenExisting)) }
            }
        }
    }
    if (source.alreadyAdded) return
    YoutubeOptionRow("Audio only", "Off keeps the video too (larger files).", draft.audioOnly, null) { draft = draft.copy(audioOnly = it) }
    YoutubeOptionRow("Skip Shorts", "Leave out videos of a minute or less.", draft.skipShorts, PodcastSheetTags.YoutubeShorts) { draft = draft.copy(skipShorts = it) }
    SbTextField(
        "Longest episode (minutes)", draft.maxMinutes, { draft = draft.copy(maxMinutes = it.filter(Char::isDigit).take(4)) },
        keyboardType = KeyboardType.Number, placeholder = "No limit",
    )
    SbTextField(
        "Add the latest N videos now", draft.backfill, { draft = draft.copy(backfill = it.filter(Char::isDigit).take(2)) },
        keyboardType = KeyboardType.Number, supporting = "From 0 to 50.",
    )
    if (!storage.allowed) Text(storage.blocked ?: READ_ONLY_TEXT, color = c.dangerText, fontSize = 13.sp)
    else Text("YouTube videos are kept on ${if (storage.where == PodcastStorageWhere.Drive) "your Google Drive" else "the server"} so they play and skip reliably.", color = c.muted, fontSize = 12.sp)
    SbPrimaryButton(
        if (busy) "Adding…" else "Add podcast", ::submit, Modifier.testTag(PodcastSheetTags.YoutubeSubmit),
        enabled = draft.valid && library != null && storage.allowed && !offline, loading = busy,
    )
    if (offline) Text("You're offline", color = c.muted, fontSize = 12.sp)
}

@Composable
private fun YoutubeOptionRow(title: String, note: String, checked: Boolean, tag: String?, onChange: (Boolean) -> Unit) {
    val c = SbTheme.colors
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Checkbox) { onChange(!checked) }.then(if (tag != null) Modifier.testTag(tag) else Modifier),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        androidx.compose.material3.Checkbox(checked, { onChange(it) })
        Column {
            Text(title, color = c.text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            Text(note, color = c.muted, fontSize = 12.sp)
        }
    }
}

/** Change how a show keeps episodes (stream or save, retention, keep video, backfill). Managers only. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ModeSheet(show: PodcastDetail, capabilities: PodcastCapabilities?, onDismiss: () -> Unit) {
    val c = SbTheme.colors
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = androidx.compose.material3.rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = c.surface2,
        contentColor = c.text,
    ) {
        ModeSheetContent(show, capabilities, onSaved = onDismiss)
    }
}

@Composable
fun ModeSheetContent(show: PodcastDetail, capabilities: PodcastCapabilities?, onSaved: () -> Unit, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    val ui = LocalLibraryUi.current
    val scope = rememberCoroutineScope()
    var draft by remember(show.id) { mutableStateOf(StorageDraft.of(show)) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val libraries by remember(ui) { ui.podcastLibraries }.collectAsState(emptyList())
    val storageFor = podcastStorageFor(libraries.firstOrNull { it.id == show.libraryId }, capabilities)
    val allowed = storageFor.allowed
    Column(
        modifier.fillMaxWidth().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("Episodes", color = c.text, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
        StorageControls(draft, { draft = it }, allowed, storageFor.blocked, storageFor)
        if (!draft.preserve && show.storageMode == "preserve" && show.preservedCount > 0) {
            Text("Switching to Stream keeps the ${show.preservedCount} copies already ${if (storageFor.where == PodcastStorageWhere.Drive) "in your Google Drive" else "on the server"}.", color = c.muted, fontSize = 12.sp)
        }
        error?.let { Text(it, color = c.dangerText, fontSize = 13.sp) }
        SbPrimaryButton(if (busy) "Saving…" else "Save", {
            if (busy || !draft.valid) return@SbPrimaryButton
            busy = true; error = null
            scope.launch {
                val r = ui.online.patchPodcast(show.id, draft.toPatch())
                busy = false
                if (r is Online.Ok) onSaved() else error = podcastFailureText(r, "Couldn't save. Try again.")
            }
        }, Modifier.testTag(PodcastSheetTags.ModeSave), enabled = draft.valid, loading = busy)
    }
}

/** "Remove podcast?": removed for everyone; copies on the server stay unless you also delete them. */
@Composable
fun RemovePodcastDialog(show: PodcastDetail, canDeleteCopies: Boolean, busy: Boolean, onDismiss: () -> Unit, onConfirm: (deleteCopies: Boolean) -> Unit) {
    val c = SbTheme.colors
    var deleteCopies by remember { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = c.surface2,
        title = { Text("Remove podcast?", color = c.text) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    "${show.title} will be removed for everyone. Episode progress is kept. Any episode copies already kept on the server stay there unless you delete them too.",
                    color = c.text2, fontSize = 14.sp,
                )
                if (canDeleteCopies) {
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Checkbox) { deleteCopies = !deleteCopies }.testTag(PodcastSheetTags.DeleteCopies),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        androidx.compose.material3.Checkbox(deleteCopies, { deleteCopies = it })
                        Text("Also delete preserved copies from the server", color = c.text, fontSize = 14.sp, modifier = Modifier.weight(1f))
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = { onConfirm(deleteCopies && canDeleteCopies) }, enabled = !busy, modifier = Modifier.testTag(PodcastSheetTags.RemoveConfirm)) {
                Text(if (busy) "Removing…" else "Remove podcast", color = c.danger)
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel", color = c.text2) } },
    )
}
