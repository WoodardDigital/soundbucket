package com.woodarddigital.soundbucket.drive

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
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
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.common.KitChoiceRow
import com.woodarddigital.soundbucket.common.KitConfirmDialog
import com.woodarddigital.soundbucket.common.KitFact
import com.woodarddigital.soundbucket.common.KitLinkRow
import com.woodarddigital.soundbucket.common.KitPill
import com.woodarddigital.soundbucket.common.KitSection
import com.woodarddigital.soundbucket.common.KitSwitchRow
import com.woodarddigital.soundbucket.common.KitTextAction
import com.woodarddigital.soundbucket.common.SERMONS_HELP
import com.woodarddigital.soundbucket.common.openCustomTab
import com.woodarddigital.soundbucket.core.data.MAX_KEY_CHARS
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbErrorBanner
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbPrimaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.designsystem.SbSecondaryButton
import com.woodarddigital.soundbucket.core.designsystem.SbTextField
import com.woodarddigital.soundbucket.core.designsystem.SbTheme
import com.woodarddigital.soundbucket.core.designsystem.timeAgo
import com.woodarddigital.soundbucket.core.model.DriveConnection

object DriveTags {
    const val KindRow = "drive_kind_row"
    const val KindNote = "drive_kind_note"
    const val SermonsSwitch = "drive_sermons_switch"
    const val Add = "drive_add"
    fun connection(id: String) = "drive_connection_$id"
    fun reconnect(id: String) = "drive_reconnect_$id"
    const val Understood = "drive_understood"
    const val PickKey = "drive_pick_key"
    const val UseKey = "drive_use_key"
    const val GoogleConnect = "drive_google_connect"
    const val CheckFolder = "drive_check_folder"
    const val CreateLibrary = "drive_create_library"
    const val BrowseUse = "drive_browse_use"
    const val BrowseMore = "drive_browse_more"
    const val BrowseRetry = "drive_browse_retry"
    const val PasteToggle = "drive_paste_toggle"
    const val PickAnother = "drive_pick_another"
    fun browseTab(tab: BrowseTab) = "drive_browse_tab_${tab.name.lowercase()}"
    fun browseRow(id: String) = "drive_browse_row_$id"
    fun crumb(index: Int) = "drive_crumb_$index"
}

class DriveHomeActions(
    val onBack: () -> Unit = {},
    val onConnect: (String?) -> Unit = {},
    val onOpenLibrary: (String) -> Unit = {},
    val onReconnect: (String) -> Unit = {},
    val onRetry: () -> Unit = {},
)

@Composable
fun DriveHomeScreen(onBack: () -> Unit, onConnect: (String?) -> Unit, onOpenLibrary: (String) -> Unit, vm: DriveHomeViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    LaunchedEffect(state.browserUrl) { state.browserUrl?.let { openCustomTab(context, it); vm.browserOpened() } }
    // A return link can arrive while this screen is showing (the app was in the background).
    androidx.lifecycle.compose.LifecycleResumeEffect(vm) { vm.checkReturn(); onPauseOrDispose {} }
    DriveHomeContent(state, DriveHomeActions(onBack, onConnect, onOpenLibrary, vm::reconnect, vm::load), vm::messageShown)
}

@Composable
fun DriveHomeContent(state: DriveHomeUiState, actions: DriveHomeActions, onMessageShown: () -> Unit = {}, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.message) { state.message?.let { snackbar.showSnackbar(it); onMessageShown() } }
    SbScreenScaffold("Google Drive", modifier, onBack = actions.onBack, onRefresh = actions.onRetry) {
        when {
            state.loading -> SbLoading()
            state.disabled -> SbEmptyState("Google Drive isn't turned on on this server.")
            state.status == null -> SbErrorState(state.error ?: "Couldn't load Google Drive.", actions.onRetry)
            else -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                state.error?.let { SbBanner(it, kind = SbBannerKind.Error) }
                if (state.connections.isEmpty()) {
                    SbEmptyState("Nothing connected yet", "SoundBucket reads the folder and never copies it. Files count against your Google storage and are streamed through the server.")
                } else {
                    KitSection("Your connections") {
                        state.connections.forEach { conn ->
                            Column(Modifier.fillMaxWidth().padding(vertical = 6.dp).testTag(DriveTags.connection(conn.id))) {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                    Text(conn.label.ifBlank { conn.accountEmail ?: conn.saEmail ?: modeName(conn.mode) }, color = c.text, fontSize = 15.sp, modifier = Modifier.weight(1f))
                                    KitPill(statusLabel(conn.status), danger = conn.status != "connected", accent = conn.status == "connected")
                                }
                                Text("${modeName(conn.mode)} · ${conn.libraries.size} libraries", color = c.muted, fontSize = 12.sp)
                                Text(conn.lastOkAt?.let { "Last synced ${timeAgo(it)}" } ?: "Not synced yet", color = c.muted, fontSize = 12.sp)
                                if (conn.status == "needs_reconnect") {
                                    val oauth = conn.mode != "service_account"
                                    KitTextAction("Reconnect", { if (oauth && conn.statusDetail != "client") actions.onReconnect(conn.id) else actions.onConnect(conn.id) }, Modifier.testTag(DriveTags.reconnect(conn.id)))
                                }
                            }
                        }
                    }
                }
                if (state.libraries.isNotEmpty()) {
                    KitSection("Your Drive libraries") {
                        state.libraries.forEach { lib ->
                            KitLinkRow(lib.name, "Google Drive · Uploads ${if (lib.uploads?.available == true) "on" else "off"}", { actions.onOpenLibrary(lib.id) })
                        }
                    }
                }
                if (state.status.canConnect) {
                    SbPrimaryButton("Add a Google Drive library", { actions.onConnect(null) }, Modifier.padding(horizontal = 16.dp).testTag(DriveTags.Add))
                } else {
                    Text("An administrator has not enabled Google Drive for your account.", color = c.muted, fontSize = 13.sp, modifier = Modifier.padding(horizontal = 16.dp))
                }
            }
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
    }
}

class DriveConnectActions(
    val onBack: () -> Unit = {},
    val vm: DriveConnectViewModel? = null,
    val onOpenLibrary: (String) -> Unit = {},
    val onKey: () -> Unit = {},
)

@Composable
fun DriveConnectScreen(onBack: () -> Unit, onOpenLibrary: (String) -> Unit, vm: DriveConnectViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    LaunchedEffect(state.browserUrl) { state.browserUrl?.let { openCustomTab(context, it); vm.browserOpened() } }
    androidx.lifecycle.compose.LifecycleResumeEffect(vm) { vm.checkReturn(); onPauseOrDispose {} }
    // System and predictive back go up one folder before they leave the folder step.
    BackHandler(enabled = state.showBrowser && (state.browser?.crumbs?.size ?: 0) > 1) { vm.browseUp() }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
        if (uri != null) vm.onKeyText(readKey(context, uri))
    }
    DriveConnectContent(state, vm, onBack, onOpenLibrary, onPickKey = { picker.launch(arrayOf("application/json", "text/plain", "application/octet-stream")) })
}

/** Reads a picked key file, stopping once it is clearly too big to be a key. */
private fun readKey(context: android.content.Context, uri: Uri): String =
    runCatching {
        context.contentResolver.openInputStream(uri)?.use { String(it.readBytes().let { b -> if (b.size > MAX_KEY_CHARS + 1) b.copyOf(MAX_KEY_CHARS + 1) else b }, Charsets.UTF_8) }.orEmpty()
    }.getOrDefault("")

@Composable
fun DriveConnectContent(state: DriveConnectUiState, vm: DriveConnectViewModel?, onBack: () -> Unit, onOpenLibrary: (String) -> Unit, onPickKey: () -> Unit, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.message) { state.message?.let { snackbar.showSnackbar(it); vm?.messageShown() } }
    SbScreenScaffold("Connect Google Drive", modifier, onBack = {
        when {
            state.step == WizardStep.Share || vm == null -> onBack()
            !vm.browseUp() -> vm.back()
        }
    }) {
        if (state.loading) { SbLoading(); return@SbScreenScaffold }
        if (!state.canConnect) { SbEmptyState("An administrator has not enabled Google Drive for your account."); return@SbScreenScaffold }
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Step ${state.step.ordinal + 1} of 5", color = c.muted, fontSize = 12.sp)
            when (state.step) {
                WizardStep.Share -> {
                    Text("What you're sharing", color = c.text, fontSize = 18.sp)
                    listOf(
                        "SoundBucket's server reads the folder you pick, and can add files to it if you allow uploads.",
                        "Audio is streamed through the server, and counts against your Google storage.",
                        "Admins can see, scan and play every Drive library, and the server's key protects the stored sign-in.",
                        "A broad Drive permission lets SoundBucket see more than the folder. Prefer a service account or read-only access.",
                    ).forEach { Text("• $it", color = c.text2, fontSize = 14.sp) }
                    KitSwitchRow("I understand", null, state.understood, { vm?.setUnderstood(it) }, tag = DriveTags.Understood)
                    SbPrimaryButton("Continue", { vm?.next() }, enabled = state.understood)
                }
                WizardStep.Mode -> {
                    Text("How do you want to connect?", color = c.text, fontSize = 18.sp)
                    // The server app ("Sign in with Google") first, as on the web.
                    val modes = state.status?.modes.orEmpty().filter { it != "server" || state.status?.serverApp?.available == true }.sortedBy { if (it == "server") 0 else 1 }
                    if (modes.isEmpty()) Text("This server has no way to connect Google Drive yet. Ask an administrator.", color = c.muted, fontSize = 14.sp)
                    modes.forEach { m ->
                        KitSection(modeName(m)) {
                            Text(modeBlurb(m, state.status?.serverApp?.scopeLevel), color = c.text2, fontSize = 13.sp)
                            KitTextAction("Choose", { vm?.pickMode(m) }, Modifier.testTag("drive_mode_$m"))
                        }
                    }
                }
                WizardStep.Connect -> ConnectStep(state, vm, onPickKey)
                WizardStep.Folder -> FolderStep(state, vm)
                WizardStep.Done -> {
                    Text("SoundBucket is reading your folder…", color = c.text, fontSize = 18.sp)
                    Text("Big folders take a while. The library appears as soon as the first files are found.", color = c.text2, fontSize = 14.sp)
                    state.createdLibraryId?.let { SbPrimaryButton("Open the library", { onOpenLibrary(it) }) }
                }
            }
            state.error?.let { SbErrorBanner(it) }
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
    }
}

private fun modeBlurb(mode: String, serverScope: String?) = when (mode) {
    "server" -> if (serverScope == "file") {
        "The easiest way. SoundBucket makes a folder called SoundBucket in your Drive and only sees files it creates."
    } else {
        "Sign in and pick any folder in your Google Drive. Google shows a \"Google hasn't verified this app\" screen once: tap Advanced, then Go to SoundBucket."
    }
    "byo" -> "Use your own Google Cloud app. More setup, full control."
    else -> "A Google service account with a JSON key. No sign-in. Uploads need a Workspace Shared Drive."
}

@Composable
private fun ConnectStep(state: DriveConnectUiState, vm: DriveConnectViewModel?, onPickKey: () -> Unit) {
    val c = SbTheme.colors
    when (state.mode) {
        "service_account" -> {
            Text("Add a service account key", color = c.text, fontSize = 18.sp)
            Text("In Google Cloud, create a service account, download its JSON key, and share your folder with its email address (Viewer, or Content manager on a Shared Drive).", color = c.text2, fontSize = 14.sp)
            SbSecondaryButton("Choose the .json key", onPickKey, Modifier.testTag(DriveTags.PickKey))
            state.keyEmail?.let { Text("Key for $it", color = c.accentText, fontSize = 14.sp) }
            SbPrimaryButton("Use this key", { vm?.useKey() }, Modifier.testTag(DriveTags.UseKey), enabled = state.keyText != null, loading = state.busy)
        }
        "byo" -> {
            Text("Connect with your Google app", color = c.text, fontSize = 18.sp)
            state.status?.redirectUri?.let { uri ->
                Text("Register this as the authorised redirect URI of your OAuth client:", color = c.text2, fontSize = 14.sp)
                Text(uri, color = c.text, fontSize = 13.sp, fontFamily = androidx.compose.ui.text.font.FontFamily.Monospace)
                val copy = com.woodarddigital.soundbucket.common.rememberCopy()
                KitTextAction("Copy", { copy(uri) })
            }
            SbTextField("Client ID", state.clientId, { vm?.setClientId(it) }, mono = true)
            SbTextField("Client secret", state.clientSecret, { vm?.setClientSecret(it) }, password = true)
            KitChoiceRow("Access", listOf("read" to "Read only", "write" to "Read and upload"), if (state.write) "write" else "read", { vm?.setWrite(it == "write") })
            val ok = Regex("^[A-Za-z0-9._-]{8,200}\\.apps\\.googleusercontent\\.com$").matches(state.clientId) && Regex("^\\S{8,200}$").matches(state.clientSecret)
            SbPrimaryButton("Connect with Google", { vm?.connectWithGoogle() }, Modifier.testTag(DriveTags.GoogleConnect), enabled = ok, loading = state.busy)
        }
        else -> {
            // The server app: a broad scope lets the person pick any folder next; `file` uses SoundBucket's own folder.
            val broad = state.needsFolder
            Text(if (broad) "Sign in with Google" else "Connect Google Drive", color = c.text, fontSize = 18.sp)
            Text("You'll sign in to Google in your browser, then come back here.", color = c.text2, fontSize = 14.sp)
            if (broad) {
                Text("Google shows a \"Google hasn't verified this app\" screen once: tap Advanced, then Go to SoundBucket.", color = c.text2, fontSize = 14.sp)
                Text("This permission is for your whole Drive. SoundBucket only reads the folder you choose, but Google's permission can't be limited to one folder.", color = c.muted, fontSize = 13.sp)
            }
            SbPrimaryButton(if (broad) "Sign in with Google" else "Connect Google Drive", { vm?.connectWithGoogle() }, Modifier.testTag(DriveTags.GoogleConnect), loading = state.busy)
        }
    }
}

@Composable
private fun FolderStep(state: DriveConnectUiState, vm: DriveConnectViewModel?) {
    val c = SbTheme.colors
    val check = state.folderCheck
    Text("Choose the folder", color = c.text, fontSize = 18.sp)
    if (!state.needsFolder) {
        Text("SoundBucket uses the folder it created in your Drive.", color = c.text2, fontSize = 14.sp)
    } else {
        val browser = state.browser
        if (state.showBrowser) {
            Text("Open the folder that holds your audio, then choose it.", color = c.text2, fontSize = 14.sp)
            if (browser != null) {
                FolderBrowser(
                    browser, state.connection?.mode ?: state.mode, checking = state.busy,
                    actions = FolderBrowserActions(
                        onTab = { vm?.browseTab(it) }, onOpen = { vm?.browseOpen(it) }, onCrumb = { vm?.browseCrumb(it) },
                        onMore = { vm?.browseMore() }, onRetry = { vm?.browseRetry() }, onUse = { vm?.useBrowsedFolder() },
                    ),
                )
            }
        } else if (check == null) {
            SbTextField("Folder link", state.folderInput, { vm?.setFolder(it) }, placeholder = "https://drive.google.com/drive/folders/…")
            Text("Open the folder in Google Drive and copy the address from the browser bar.", color = c.muted, fontSize = 12.sp)
            SbSecondaryButton("Check folder", { vm?.checkFolder() }, Modifier.testTag(DriveTags.CheckFolder), enabled = state.folderInput.isNotBlank() && !state.busy)
        }
        if (state.busy && check == null) Text("Checking the folder…", color = c.muted, fontSize = 13.sp)
        check?.let { f ->
            KitSection("Folder") {
                Text("${f.name} · ${if (f.driveType == "shared") "Shared Drive" else "My Drive"}", color = c.accentText, fontSize = 15.sp, fontWeight = androidx.compose.ui.text.font.FontWeight.SemiBold)
                Text(
                    if (f.writable) "You can play from it, and uploads will work." else "You can play from it. ${writeBlockedText(f.writeBlockedReason) ?: "Uploads aren't available here."}",
                    color = c.text2, fontSize = 13.sp,
                )
                KitTextAction("Choose a different folder", { vm?.pickAnother() }, Modifier.heightIn(min = 48.dp).testTag(DriveTags.PickAnother))
            }
        }
        if (state.canBrowse && check == null) {
            KitTextAction(
                if (state.pasteLink) "Browse my folders instead" else "Paste a folder link instead", { vm?.togglePaste() },
                Modifier.heightIn(min = 48.dp).testTag(DriveTags.PasteToggle), enabled = !state.busy,
            )
        }
    }
    if (!state.needsFolder || check != null) {
        SbTextField("Library name", state.libraryName, { vm?.setLibraryName(it) })
        val kinds = kindOptions(check?.podcastAllowed, check?.writeBlockedReason)
        val kind = effectiveKind(state.kind, check?.podcastAllowed)
        val podcast = kinds.firstOrNull { it.value == "podcast" }
        KitChoiceRow(
            "Contains", kinds.map { it.value to it.label }, kind, { vm?.setKind(it ?: "music") },
            disabledValues = kinds.filter { it.disabled }.map { it.value }.toSet(), tag = DriveTags.KindRow,
        )
        val kindNote = if (kind == "podcast") PODCAST_HELP else podcast?.reason
        if (kindNote != null) Text(kindNote, color = c.muted, fontSize = 12.sp, modifier = Modifier.testTag(DriveTags.KindNote))
        if (kind == "book") {
            KitSwitchRow("Sermons", SERMONS_HELP, state.sermons, { vm?.setSermons(it) }, tag = DriveTags.SermonsSwitch)
        }
        val ready = state.libraryName.isNotBlank() && (!state.needsFolder || check != null)
        SbPrimaryButton("Create library", { vm?.createLibrary() }, Modifier.testTag(DriveTags.CreateLibrary), enabled = ready, loading = state.busy)
    }
}

@Composable
fun DriveLibraryScreen(onBack: () -> Unit, onConnect: (String?) -> Unit, vm: DriveLibraryViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    val context = LocalContext.current
    LaunchedEffect(state.browserUrl) { state.browserUrl?.let { openCustomTab(context, it); vm.browserOpened() } }
    LaunchedEffect(state.deleted) { if (state.deleted) onBack() }
    DriveLibraryContent(state, vm, onBack, onConnect)
}

@Composable
fun DriveLibraryContent(state: DriveLibraryUiState, vm: DriveLibraryViewModel?, onBack: () -> Unit, onConnect: (String?) -> Unit, modifier: Modifier = Modifier) {
    val c = SbTheme.colors
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.message) { state.message?.let { snackbar.showSnackbar(it); vm?.messageShown() } }
    var confirm by remember { mutableStateOf<String?>(null) }
    var alsoRemove by remember { mutableStateOf(false) }
    var person by remember { mutableStateOf("") }
    SbScreenScaffold(state.name.ifBlank { "Drive library" }, modifier, onBack = onBack) {
        val s = state.status
        when {
            state.loading -> SbLoading()
            s == null -> SbErrorState(state.error ?: "Couldn't load this library.", { vm?.load() })
            else -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                state.error?.let { SbBanner(it, kind = SbBannerKind.Error) }
                if (s.status == "needs_reconnect" || s.status == "revoked") {
                    KitSection("Reconnect needed") {
                        Text(reconnectText(s.statusDetail, state.connection?.connectedAt, state.connection?.lastOkAt), color = c.text2, fontSize = 14.sp)
                        if (state.owner) {
                            SbPrimaryButton("Reconnect", { if (s.statusDetail == "client") onConnect(state.connection?.id) else vm?.reconnect() }, Modifier.padding(top = 8.dp), loading = state.busy)
                        } else Text("The owner needs to reconnect Google Drive.", color = c.muted, fontSize = 13.sp)
                    }
                }
                KitSection("Connection") {
                    KitFact("Account", s.accountEmail ?: state.connection?.saEmail ?: "Unknown")
                    KitFact("Folder", s.rootName ?: "Unknown")
                    KitFact("Access", scopeText(s.scopeLevel))
                    KitFact("Status", statusLabel(s.status))
                    KitFact("Last sync", s.lastScanAt?.let { timeAgo(it) } ?: "Not yet")
                    KitFact("Last change check", s.lastChangesAt?.let { timeAgo(it) } ?: "Not yet")
                    KitFact("Files indexed", s.nodes.toString())
                    if (!state.owner) Text("Shared with you${state.sharedBy?.let { " by $it" } ?: ""}. You can listen; the owner manages the connection.", color = c.muted, fontSize = 12.sp)
                }
                if (s.status == "connected") {
                    KitSection("Scanning") {
                        Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                            KitTextAction("Rescan", { vm?.rescan(false) }, enabled = !state.busy)
                            KitTextAction("Full rescan", { vm?.rescan(true) }, enabled = !state.busy)
                        }
                    }
                }
                KitSection("Uploads") {
                    Text(if (s.writable) "Available." else writeBlockedText(s.writeBlockedReason) ?: "Not available.", color = c.text2, fontSize = 14.sp)
                }
                if (state.owner) {
                    KitSection("Sharing") {
                        state.grants.forEach { g ->
                            Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                                Text(g.username, color = c.text, fontSize = 14.sp)
                                KitSwitchRow("Can download", null, g.canDownload, { vm?.setCanDownload(g, it) })
                                KitTextAction("Remove ${g.username}", { vm?.unshare(g) }, danger = true)
                            }
                        }
                        if (state.grants.isEmpty()) Text("Not shared with anyone.", color = c.muted, fontSize = 13.sp)
                        SbTextField("Add person (exact username)", person, { person = it })
                        KitTextAction("Add person", { vm?.share(person); person = "" }, enabled = person.isNotBlank() && !state.busy)
                    }
                    KitSection("Connection and library") {
                        if (state.connection != null) KitTextAction("Disconnect Google Drive", { confirm = "disconnect" }, danger = true)
                        KitTextAction("Delete library", { confirm = "delete" }, danger = true)
                    }
                }
            }
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
        when (confirm) {
            "disconnect" -> KitConfirmDialog(
                "Disconnect Google Drive?", "SoundBucket forgets the sign-in. Libraries stop working until you reconnect. Your Drive files are never touched.", "Disconnect",
                { vm?.disconnect(alsoRemove); confirm = null }, { confirm = null }, destructive = true,
            ) { KitSwitchRow("Also remove the libraries from SoundBucket", null, alsoRemove, { alsoRemove = it }) }
            "delete" -> KitConfirmDialog(
                "Delete this library?", "It is removed from SoundBucket, with its caches. Your Drive files are never deleted.", "Delete",
                { vm?.deleteLibrary(); confirm = null }, { confirm = null }, destructive = true,
            )
        }
    }
}
