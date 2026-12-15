package com.woodarddigital.soundbucket.drive

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.navigation.toRoute
import com.woodarddigital.soundbucket.core.data.AuthorizeResult
import com.woodarddigital.soundbucket.core.data.DriveRepository
import com.woodarddigital.soundbucket.core.data.DriveReturn
import com.woodarddigital.soundbucket.core.data.DriveReturns
import com.woodarddigital.soundbucket.core.data.KeyCheck
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.checkServiceAccountKey
import com.woodarddigital.soundbucket.core.data.parseDriveFolder
import com.woodarddigital.soundbucket.core.model.DriveConnection
import com.woodarddigital.soundbucket.core.model.DriveFolderCheck
import com.woodarddigital.soundbucket.core.model.DriveLibraryStatus
import com.woodarddigital.soundbucket.core.model.DriveStatus
import com.woodarddigital.soundbucket.core.model.LibraryGrant
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.network.managementMessage
import com.woodarddigital.soundbucket.nav.DriveConnect
import com.woodarddigital.soundbucket.nav.DriveLibrary
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Finishes an app-flow connect or reports a failed one. Shared by the Drive screens that can be showing when the browser returns. */
internal class ReturnHandler(private val drive: DriveRepository, private val returns: DriveReturns) {
    sealed interface Outcome {
        /** Only after `POST .../confirm` answered 200 `result: "ok"`. */
        data class Connected(val connection: DriveConnection) : Outcome

        /** A return without a code (`result=ok` from an older flow): the link proves nothing, so re-read the connection. */
        data class Refresh(val connectionId: String) : Outcome
        data class Failed(val message: String) : Outcome
    }

    /** Takes the pending return (so no other screen handles it) and, when it carries a code, calls confirm. Null when nothing is pending. */
    suspend fun handle(): Outcome? {
        val ret: DriveReturn = returns.take() ?: return null
        return when {
            ret.pending -> try {
                Outcome.Connected(drive.confirm(ret.connectionId!!, ret.confirm!!))
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Outcome.Failed(e.confirmMessage())
            }
            ret.ok && ret.connectionId != null -> Outcome.Refresh(ret.connectionId!!)
            else -> Outcome.Failed(returnFailureText(ret.result, ret.reason))
        }
    }
}

data class DriveHomeUiState(
    val loading: Boolean = true,
    /** The Drive routes are off (404) or Drive is turned off. */
    val disabled: Boolean = false,
    val status: DriveStatus? = null,
    val connections: List<DriveConnection> = emptyList(),
    val libraries: List<MeLibrary> = emptyList(),
    val error: String? = null,
    val message: String? = null,
    val busy: Boolean = false,
    /** A Google sign-in address to open in a Custom Tab; the screen opens it once and calls [DriveHomeViewModel.browserOpened]. */
    val browserUrl: String? = null,
)

@HiltViewModel
class DriveHomeViewModel @Inject constructor(
    private val drive: DriveRepository,
    private val me: MeRepository,
    returns: DriveReturns,
) : ViewModel() {
    private val handler = ReturnHandler(drive, returns)
    private val _state = MutableStateFlow(DriveHomeUiState())
    val state: StateFlow<DriveHomeUiState> = _state

    init {
        load()
    }

    fun load() {
        viewModelScope.launch {
            _state.update { it.copy(loading = it.status == null, error = null) }
            try {
                val status = drive.statusOrNull()
                if (status == null || !status.enabled) {
                    _state.update { it.copy(loading = false, disabled = true) }
                } else {
                    val connections = drive.connections()
                    me.refresh(force = true)
                    val libs = me.current().libraries.filter { it.storageType == "gdrive" && it.owned != false }
                    _state.update { it.copy(loading = false, disabled = false, status = status, connections = connections, libraries = libs) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, error = e.managementMessage()) }
            }
            checkReturn()
        }
    }

    /** Called when the screen comes up and when a return link arrives. */
    fun checkReturn() {
        viewModelScope.launch {
            when (val out = handler.handle()) {
                null -> Unit
                is ReturnHandler.Outcome.Connected -> {
                    _state.update { it.copy(message = "Connected${out.connection.accountEmail?.let { e -> " as $e" } ?: ""}.") }
                    load()
                }
                // The list shows each connection's status as the server has it.
                is ReturnHandler.Outcome.Refresh -> load()
                is ReturnHandler.Outcome.Failed -> _state.update { it.copy(error = out.message) }
            }
        }
    }

    fun reconnect(connectionId: String) {
        viewModelScope.launch {
            _state.update { it.copy(busy = true, error = null) }
            try {
                when (val r = drive.authorize(connectionId)) {
                    is AuthorizeResult.Open -> _state.update { it.copy(browserUrl = r.url) }
                    AuthorizeResult.NeedsWeb -> _state.update { it.copy(message = "Connect that account from the SoundBucket web app, then come back here.") }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(error = e.managementMessage()) }
            } finally {
                _state.update { it.copy(busy = false) }
            }
        }
    }

    fun browserOpened() = _state.update { it.copy(browserUrl = null) }

    fun messageShown() = _state.update { it.copy(message = null) }
}

enum class WizardStep { Share, Mode, Connect, Folder, Done }

data class DriveConnectUiState(
    val step: WizardStep = WizardStep.Share,
    val loading: Boolean = true,
    val status: DriveStatus? = null,
    val understood: Boolean = false,
    val mode: String? = null,
    val connection: DriveConnection? = null,
    val clientId: String = "",
    val clientSecret: String = "",
    val write: Boolean = false,
    val keyEmail: String? = null,
    val keyText: String? = null,
    val folderInput: String = "",
    val folderCheck: DriveFolderCheck? = null,
    /** The folder picked in the browser (its id); the pasted link is used when [pasteLink] is on. */
    val chosenFolder: String? = null,
    /** "Paste a folder link instead" is on. */
    val pasteLink: Boolean = false,
    /** The folder browser, once the folder step has opened it. */
    val browser: FolderBrowserState? = null,
    val libraryName: String = "",
    val kind: String = "music",
    val sermons: Boolean = false,
    val createdLibraryId: String? = null,
    val busy: Boolean = false,
    val error: String? = null,
    val message: String? = null,
    val browserUrl: String? = null,
) {
    val canConnect: Boolean get() = status?.enabled == true && status.canConnect

    private val connMode: String? get() = connection?.mode ?: mode

    /** The connection's own scope once it exists, else the server app's (DRIVE-SIGNIN-SPEC S3). */
    val scopeLevel: String? get() = folderScope(connection?.scopeLevel, status?.serverApp?.scopeLevel)

    /** Only the server app at the `file` scope uses its own folder; everything else picks one and sends it. */
    val needsFolder: Boolean get() = !serverFileScope(connMode, scopeLevel)

    /** The server has the folder browser and this connection can see the person's folders. */
    val canBrowse: Boolean get() = browserAvailable(status?.browse, connMode, scopeLevel)

    val showBrowser: Boolean get() = step == WizardStep.Folder && needsFolder && canBrowse && !pasteLink && folderCheck == null

    /** The folder id that Create sends: null only for the server app at the `file` scope. */
    val folderToSend: String?
        get() = when {
            !needsFolder -> null
            chosenFolder != null && !pasteLink -> chosenFolder
            else -> parseDriveFolder(folderInput)
        }
}

/**
 * The connect steps. Mode B (service account) takes a JSON key picked with the system file picker. Modes A and C open
 * Google in a Custom Tab and come back through the `soundbucket://drive/connected` link, which carries a one-time code the
 * app confirms with the server. A server that doesn't know the app return says so, and the person connects from the web.
 */
@HiltViewModel
class DriveConnectViewModel internal constructor(
    private val resumeConnection: String?,
    private val drive: DriveRepository,
    returns: DriveReturns,
) : ViewModel() {
    @Inject constructor(savedState: SavedStateHandle, drive: DriveRepository, returns: DriveReturns) :
        this(savedState.toRoute<DriveConnect>().connection, drive, returns)

    private val handler = ReturnHandler(drive, returns)
    private val _state = MutableStateFlow(DriveConnectUiState())
    val state: StateFlow<DriveConnectUiState> = _state

    init {
        // Open the browser the first time the folder step can show it (however the wizard got there).
        viewModelScope.launch {
            _state.map { it.showBrowser && it.connection != null && it.browser?.connectionId != it.connection.id }.distinctUntilChanged().collect { if (it) startBrowsing() }
        }
        viewModelScope.launch {
            try {
                val status = drive.statusOrNull()
                _state.update { it.copy(status = status, loading = false) }
                resumeConnection?.let { id ->
                    val c = drive.connection(id)
                    _state.update { it.copy(connection = c, mode = c.mode, step = if (c.status == "connected") WizardStep.Folder else WizardStep.Connect) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, error = e.managementMessage()) }
            }
            checkReturn()
        }
    }

    fun checkReturn() {
        viewModelScope.launch {
            when (val out = handler.handle()) {
                null -> Unit
                is ReturnHandler.Outcome.Connected -> _state.update {
                    it.copy(connection = out.connection, mode = out.connection.mode, step = WizardStep.Folder, error = null,
                        message = "Connected${out.connection.accountEmail?.let { e -> " as $e" } ?: ""}.")
                }
                is ReturnHandler.Outcome.Refresh -> try {
                    // No "Connected" from a link alone: show the connection as the server has it, on the Connect step.
                    val c = drive.connection(out.connectionId)
                    _state.update { it.copy(connection = c, mode = c.mode, step = WizardStep.Connect, error = null) }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    _state.update { it.copy(step = WizardStep.Connect, error = e.managementMessage()) }
                }
                is ReturnHandler.Outcome.Failed -> _state.update { it.copy(step = WizardStep.Connect, error = out.message) }
            }
        }
    }

    fun setUnderstood(v: Boolean) = _state.update { it.copy(understood = v) }
    fun next() = _state.update { it.copy(step = WizardStep.entries[(it.step.ordinal + 1).coerceAtMost(WizardStep.Done.ordinal)], error = null) }
    fun back() = _state.update { it.copy(step = WizardStep.entries[(it.step.ordinal - 1).coerceAtLeast(0)], error = null) }
    fun pickMode(mode: String) = _state.update { it.copy(mode = mode, step = WizardStep.Connect, error = null) }
    fun setClientId(v: String) = _state.update { it.copy(clientId = v.trim()) }
    fun setClientSecret(v: String) = _state.update { it.copy(clientSecret = v.trim()) }
    fun setWrite(v: Boolean) = _state.update { it.copy(write = v) }
    fun setFolder(v: String) = _state.update { it.copy(folderInput = v, folderCheck = null, chosenFolder = null) }
    fun setLibraryName(v: String) = _state.update { it.copy(libraryName = v.take(100)) }
    fun setKind(v: String) = _state.update { it.copy(kind = v) }
    fun setSermons(v: Boolean) = _state.update { it.copy(sermons = v) }
    fun browserOpened() = _state.update { it.copy(browserUrl = null) }
    fun messageShown() = _state.update { it.copy(message = null) }

    /** The text of the picked key file (the screen reads it, at most 64 KiB). */
    fun onKeyText(text: String) {
        when (val check = checkServiceAccountKey(text)) {
            is KeyCheck.Valid -> _state.update { it.copy(keyText = text, keyEmail = check.email, error = null) }
            is KeyCheck.Invalid -> _state.update { it.copy(keyText = null, keyEmail = null, error = check.reason) }
        }
    }

    fun useKey() {
        val text = _state.value.keyText ?: return
        run {
            val c = drive.connectServiceAccount(text)
            _state.update { it.copy(connection = c, keyText = null, step = WizardStep.Folder, message = "Connected as ${c.saEmail ?: "the service account"}.") }
        }
    }

    /** Modes A and C: make the connection, ask for the Google address, and let the screen open it. */
    fun connectWithGoogle() {
        val s = _state.value
        val mode = s.mode ?: return
        run {
            val conn = s.connection ?: drive.createConnection(
                mode, scopeLevel = if (mode == "byo") (if (s.write) "write" else "read") else null,
                clientId = s.clientId.takeIf { mode == "byo" }, clientSecret = s.clientSecret.takeIf { mode == "byo" },
            )
            _state.update { it.copy(connection = conn) }
            when (val r = drive.authorize(conn.id)) {
                is AuthorizeResult.Open -> _state.update { it.copy(browserUrl = r.url) }
                AuthorizeResult.NeedsWeb -> _state.update { it.copy(error = "This server can't return to the app yet. Connect that account from the SoundBucket web app, then come back here.") }
            }
        }
    }

    fun checkFolder() {
        val s = _state.value
        val conn = s.connection ?: return
        val id = parseDriveFolder(s.folderInput)
        if (id == null) {
            _state.update { it.copy(error = "That doesn't look like a Google Drive folder link.") }
            return
        }
        run {
            val check = drive.checkFolder(conn.id, id)
            _state.update { it.copy(folderCheck = check, chosenFolder = null, libraryName = it.libraryName.ifBlank { check.name }) }
        }
    }

    // ---- folder browser (DRIVE-SIGNIN-SPEC S3) ----

    private var browseJob: Job? = null

    /** Opens the browser at the first tab's root. Idempotent: a browser already open for this connection keeps its place. */
    fun startBrowsing() {
        val s = _state.value
        val conn = s.connection ?: return
        if (s.browser?.connectionId == conn.id || !s.canBrowse) return
        _state.update { it.copy(browser = FolderBrowserState.start(conn.id, conn.mode)) }
        loadFolders(more = false)
    }

    fun browseTab(tab: BrowseTab) {
        val b = _state.value.browser ?: return
        if (b.tab == tab) return
        val mode = _state.value.connection?.mode ?: _state.value.mode
        go(b.copy(tab = tab, crumbs = listOf(rootCrumb(tab, mode))))
    }

    fun browseOpen(entry: com.woodarddigital.soundbucket.core.model.DriveFolderEntry) {
        val b = _state.value.browser ?: return
        go(b.copy(crumbs = pushCrumb(b.crumbs, Crumb(entry.id, entry.name))))
    }

    fun browseCrumb(index: Int) {
        val b = _state.value.browser ?: return
        if (index == b.crumbs.lastIndex) return
        go(b.copy(crumbs = popToCrumb(b.crumbs, index)))
    }

    /** System or top-bar back on the folder step: up one level. False at a tab's root (the caller then leaves the step). */
    fun browseUp(): Boolean {
        val s = _state.value
        val b = s.browser ?: return false
        if (!s.showBrowser || b.crumbs.size < 2) return false
        go(b.copy(crumbs = popToCrumb(b.crumbs, b.crumbs.size - 2)))
        return true
    }

    fun browseMore() {
        val b = _state.value.browser ?: return
        if (b.nextPageToken == null || b.loading || b.loadingMore) return
        loadFolders(more = true)
    }

    fun browseRetry() = loadFolders(more = false)

    /** "Use this folder": the same check as a pasted link, then its result and the name/kind form. */
    fun useBrowsedFolder() {
        val s = _state.value
        val conn = s.connection ?: return
        val b = s.browser ?: return
        if (!b.usable || b.loading || s.busy) return
        val folder = b.current
        run {
            val check = drive.checkFolder(conn.id, folder.id)
            _state.update { it.copy(folderCheck = check, chosenFolder = folder.id, libraryName = it.libraryName.ifBlank { check.name }) }
        }
    }

    /** "Choose a different folder": back to the browser (where it was) or the link field. */
    fun pickAnother() = _state.update { it.copy(folderCheck = null, chosenFolder = null, error = null) }

    /** "Paste a folder link instead" / "Browse my folders instead". */
    fun togglePaste() = _state.update { it.copy(pasteLink = !it.pasteLink, folderCheck = null, chosenFolder = null, error = null) }

    private fun go(next: FolderBrowserState) {
        _state.update { it.copy(browser = next.copy(entries = emptyList(), nextPageToken = null, loaded = false, error = null)) }
        loadFolders(more = false)
    }

    private fun loadFolders(more: Boolean) {
        val conn = _state.value.connection ?: return
        val start = _state.value.browser ?: return
        // A newer level replaces any load still running, so a slow answer never lands on the wrong folder.
        browseJob?.cancel()
        browseJob = viewModelScope.launch {
            updateBrowser { it.copy(loading = !more, loadingMore = more, error = null) }
            try {
                val page = drive.folders(conn.id, start.current.id, if (more) start.nextPageToken else null)
                updateBrowser {
                    it.copy(
                        entries = if (more) it.entries + page.entries else page.entries, nextPageToken = page.nextPageToken,
                        sharedAvailable = page.sharedDrivesAvailable, loading = false, loadingMore = false, loaded = true,
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                updateBrowser {
                    it.copy(error = e.managementMessage(), entries = if (more) it.entries else emptyList(), nextPageToken = null, loading = false, loadingMore = false)
                }
            }
        }
    }

    private fun updateBrowser(f: (FolderBrowserState) -> FolderBrowserState) = _state.update { s -> s.browser?.let { s.copy(browser = f(it)) } ?: s }

    fun createLibrary() {
        val s = _state.value
        val conn = s.connection ?: return
        if (s.needsFolder && s.folderCheck == null) {
            _state.update { it.copy(error = "Check the folder first.") }
            return
        }
        val folder = s.folderToSend
        if (s.needsFolder && folder == null) {
            _state.update { it.copy(error = "Choose a folder.") }
            return
        }
        run {
            val lib = drive.createLibrary(s.libraryName, effectiveKind(s.kind, s.folderCheck?.podcastAllowed), conn.id, folder, s.sermons)
            _state.update { it.copy(createdLibraryId = lib.id, step = WizardStep.Done) }
        }
    }

    private fun run(block: suspend () -> Unit) {
        viewModelScope.launch {
            _state.update { it.copy(busy = true, error = null) }
            try {
                block()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(error = e.managementMessage()) }
            } finally {
                _state.update { it.copy(busy = false) }
            }
        }
    }
}

data class DriveLibraryUiState(
    val loading: Boolean = true,
    val status: DriveLibraryStatus? = null,
    val connection: DriveConnection? = null,
    val owner: Boolean = true,
    val sharedBy: String? = null,
    val name: String = "",
    val grants: List<LibraryGrant> = emptyList(),
    val allowSharedUploads: Boolean = false,
    val error: String? = null,
    val message: String? = null,
    val busy: Boolean = false,
    val browserUrl: String? = null,
    val deleted: Boolean = false,
)

@HiltViewModel
class DriveLibraryViewModel internal constructor(
    private val id: String,
    private val drive: DriveRepository,
    private val me: MeRepository,
) : ViewModel() {
    @Inject constructor(savedState: SavedStateHandle, drive: DriveRepository, me: MeRepository) :
        this(savedState.toRoute<DriveLibrary>().id, drive, me)

    private val _state = MutableStateFlow(DriveLibraryUiState())
    val state: StateFlow<DriveLibraryUiState> = _state

    init {
        load()
    }

    fun load() {
        viewModelScope.launch {
            try {
                val lib = me.current().libraries.firstOrNull { it.id == id }
                val owner = lib?.owned != false
                val status = drive.library(id)
                val conns = runCatching { drive.connections() }.getOrDefault(emptyList())
                val conn = conns.firstOrNull { c -> c.libraries.any { it.id == id } }
                val grants = if (owner) runCatching { drive.grants(id) }.getOrNull() else null
                _state.update {
                    it.copy(loading = false, status = status, connection = conn, owner = owner, sharedBy = lib?.sharedBy, name = lib?.name.orEmpty(),
                        grants = grants?.grants.orEmpty(), allowSharedUploads = grants?.allowSharedUploads == true, error = null)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, error = e.managementMessage()) }
            }
        }
    }

    fun rescan(full: Boolean) = act { 
        val started = drive.rescan(id, full)
        _state.update { it.copy(message = if (started) "Scan started." else "A scan is already running.") }
    }

    fun share(username: String) = act {
        val g = drive.share(id, username, true)
        _state.update { it.copy(grants = it.grants.filterNot { x -> x.userId == g.userId } + g, message = "Shared with ${g.username}.") }
    }

    fun setCanDownload(grant: LibraryGrant, value: Boolean) = act {
        val g = drive.share(id, grant.username, value)
        _state.update { it.copy(grants = it.grants.map { x -> if (x.userId == g.userId) g else x }) }
    }

    fun unshare(grant: LibraryGrant) = act {
        drive.unshare(id, grant.userId)
        _state.update { it.copy(grants = it.grants.filterNot { x -> x.userId == grant.userId }, message = "Removed ${grant.username}.") }
    }

    fun reconnect() {
        val conn = _state.value.connection ?: return
        act {
            when (val r = drive.authorize(conn.id)) {
                is AuthorizeResult.Open -> _state.update { it.copy(browserUrl = r.url) }
                AuthorizeResult.NeedsWeb -> _state.update { it.copy(message = "Connect that account from the SoundBucket web app, then come back here.") }
            }
        }
    }

    /** "Disconnect Google Drive"; with [removeLibraries] the libraries it fed are removed from SoundBucket too (never Drive files). */
    fun disconnect(removeLibraries: Boolean) {
        val conn = _state.value.connection ?: return
        act {
            val res = drive.disconnect(conn.id)
            if (removeLibraries) res.affectedLibraries.forEach { runCatching { drive.deleteLibrary(it.id) } }
            me.refresh(force = true)
            _state.update { it.copy(deleted = removeLibraries, message = "Disconnected from Google Drive.") }
            if (!removeLibraries) load()
        }
    }

    fun deleteLibrary() = act {
        drive.deleteLibrary(id)
        me.refresh(force = true)
        _state.update { it.copy(deleted = true) }
    }

    fun browserOpened() = _state.update { it.copy(browserUrl = null) }
    fun messageShown() = _state.update { it.copy(message = null) }

    private fun act(block: suspend () -> Unit) {
        viewModelScope.launch {
            _state.update { it.copy(busy = true, error = null) }
            try {
                block()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(error = e.managementMessage()) }
            } finally {
                _state.update { it.copy(busy = false) }
            }
        }
    }
}
