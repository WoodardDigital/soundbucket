package com.woodarddigital.soundbucket.upload

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.model.CreateLibraryRequest
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.UploadHints
import com.woodarddigital.soundbucket.core.model.UploadSession
import com.woodarddigital.soundbucket.core.model.UploadedGroup
import com.woodarddigital.soundbucket.core.network.UploadsApi
import com.woodarddigital.soundbucket.core.network.managementMessage
import com.woodarddigital.soundbucket.core.upload.PickedFile
import com.woodarddigital.soundbucket.core.upload.UploadManager
import com.woodarddigital.soundbucket.core.upload.UploadRules
import com.woodarddigital.soundbucket.core.upload.UploadRunState
import com.woodarddigital.soundbucket.core.upload.UploadSource
import com.woodarddigital.soundbucket.core.upload.UploadTracker
import com.woodarddigital.soundbucket.core.designsystem.formatBytes
import com.woodarddigital.soundbucket.library.UploadRow
import com.woodarddigital.soundbucket.library.uploadLibraries
import com.woodarddigital.soundbucket.library.uploadRowOf
import com.woodarddigital.soundbucket.library.uploadsOffText
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The details form. Only non-empty fields are sent, trimmed (the server rejects unknown keys and long values). */
data class UploadForm(
    val title: String = "", val author: String = "", val series: String = "", val sequence: String = "",
    val narrator: String = "", val year: String = "", val artist: String = "", val album: String = "",
) {
    fun hints(kind: String): UploadHints {
        fun v(s: String) = s.trim().take(200).ifEmpty { null }
        return if (kind == "book") {
            UploadHints(author = v(author), title = v(title), series = v(series), sequence = v(sequence)?.take(20), narrator = v(narrator), year = v(year)?.take(4))
        } else {
            UploadHints(artist = v(artist), album = v(album))
        }
    }
}

data class UnfinishedUpload(val session: UploadSession, val label: String, val canResume: Boolean, val sentParts: Int, val totalParts: Int)

data class UploadUiState(
    val loaded: Boolean = false,
    val row: UploadRow = UploadRow.Hidden,
    /** Why uploads are off for the whole server (read-only, disabled), or null. */
    val offText: String? = null,
    val offline: Boolean = false,
    val libraries: List<MeLibrary> = emptyList(),
    val canCreateLibraries: Boolean = false,
    val selectedLibraryId: String? = null,
    val picked: List<PickedFile> = emptyList(),
    val perFileErrors: List<String?> = emptyList(),
    val generalError: String? = null,
    val form: UploadForm = UploadForm(),
    val runs: List<UploadRunState> = emptyList(),
    val unfinished: List<UnfinishedUpload> = emptyList(),
    val uploaded: List<UploadedGroup> = emptyList(),
    val chunkMb: Int = 0,
    val busy: Boolean = false,
    val error: String? = null,
    val message: String? = null,
) {
    val selected: MeLibrary? get() = libraries.firstOrNull { it.id == selectedLibraryId }
    val kind: String get() = if (selected?.kind == "book" || selected?.isSermons == true) "book" else "music"
    val canStart: Boolean get() = selected != null && picked.isNotEmpty() && generalError == null && perFileErrors.all { it == null } && !busy && !offline
    /** A Drive library whose uploads are off (reconnect or Shared Drive needed): the reason code. */
    val driveBlockedReason: String? get() = selected?.takeIf { it.storageType == "gdrive" && it.uploads?.available == false }?.uploads?.reason
}

/**
 * The Upload screen. Picking files checks them against the server's limits the way the web does; Start creates the
 * session and hands the bytes to the foreground worker (the progress here and in the notification is the worker's). An
 * upload left unfinished resumes without picking again when this phone still holds the file addresses, otherwise by
 * picking the same files again.
 */
@HiltViewModel
class UploadViewModel @Inject constructor(
    private val me: MeRepository,
    private val api: UploadsApi,
    private val manager: UploadManager,
    private val source: UploadSource,
    tracker: UploadTracker,
    network: NetworkMonitor,
) : ViewModel() {
    private val local = MutableStateFlow(UploadUiState())
    private var doneSeen = emptySet<String>()

    val state: StateFlow<UploadUiState> = combine(me.snapshot, local, tracker.states, network.online) { snap, l, runs, online ->
        val libs = uploadLibraries(snap)
        val selected = l.selectedLibraryId?.takeIf { id -> libs.any { it.id == id } } ?: libs.firstOrNull()?.id
        val lib = libs.firstOrNull { it.id == selected }
        val validation = validateFor(snap, lib, l.picked)
        l.copy(
            loaded = snap.loaded, row = uploadRowOf(snap), offText = snap.uploads?.takeIf { !it.available }?.let { uploadsOffText(it.unavailableReason) },
            offline = !online, libraries = libs, canCreateLibraries = snap.uploads?.canCreateLibraries == true, selectedLibraryId = selected,
            perFileErrors = validation?.perFile ?: emptyList(), generalError = validation?.general,
            runs = runs.values.sortedBy { it.sessionId }, chunkMb = ((snap.uploads?.chunkBytes ?: 0) / (1024 * 1024)).toInt(),
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), UploadUiState())

    init {
        viewModelScope.launch {
            me.refresh()
            loadLists()
        }
        viewModelScope.launch {
            tracker.states.collect { map ->
                val done = map.filterValues { it.phase == com.woodarddigital.soundbucket.core.upload.RunPhase.Done }.keys
                if (!doneSeen.containsAll(done)) {
                    doneSeen = doneSeen + done
                    me.refresh(force = true)
                    loadLists()
                }
            }
        }
    }

    private fun validateFor(snap: MeSnapshot, lib: MeLibrary?, files: List<PickedFile>): UploadRules.Validation? {
        if (lib == null || files.isEmpty()) return null
        val u = snap.uploads
        val quota = snap.quota
        val allowance = if (lib.storageType == "gdrive" || quota == null || quota.unlimited || snap.user?.isAdmin == true || quota.maxStorageBytes == null) null
        else maxOf(0L, quota.maxStorageBytes!! - quota.usedBytes)
        return UploadRules.validate(
            if (lib.kind == "book" || lib.isSermons) "book" else "music", files,
            UploadRules.Limits(maxFileBytes = u?.maxFileBytes?.takeIf { it > 0 } ?: Long.MAX_VALUE, maxFiles = u?.maxFiles?.takeIf { it > 0 } ?: Int.MAX_VALUE, allowanceBytes = allowance),
        )
    }

    fun loadLists() {
        viewModelScope.launch {
            try {
                val sessions = api.uploads("all", 20).uploads.filter { it.isOpen && it.files.any { f -> f.needsBytes } }
                val libs = me.current().reachableLibraries
                val unfinished = sessions.map { s ->
                    val needs = s.files.filter { it.needsBytes }
                    UnfinishedUpload(
                        s, libs.firstOrNull { it.id == s.libraryId }?.name ?: "Upload", manager.hasManifest(s.id),
                        needs.sumOf { it.receivedParts?.size ?: 0 }, needs.sumOf { it.chunkCount },
                    )
                }
                val uploaded = api.uploaded(50, 0).groups
                local.update { it.copy(unfinished = unfinished, uploaded = uploaded) }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Offline or off: the lists keep what they had.
            }
        }
    }

    fun selectLibrary(id: String) = local.update { it.copy(selectedLibraryId = id, picked = emptyList(), error = null) }

    fun setForm(form: UploadForm) = local.update { it.copy(form = form) }

    /** [uris] came from the document picker. Names and sizes are read here, off the main thread. */
    fun onPicked(uris: List<String>) {
        viewModelScope.launch {
            val files = withContext(Dispatchers.IO) { uris.mapNotNull { source.describe(it) } }
            val kindBook = state.value.kind == "book"
            local.update { s ->
                val merged = (s.picked + files).distinctBy { it.uri }
                val firstAudio = merged.firstOrNull { !UploadRules.isCover(it.name) }
                s.copy(
                    picked = merged,
                    form = if (kindBook && s.form.title.isBlank() && firstAudio != null) s.form.copy(title = UploadRules.defaultTitle(firstAudio.name)) else s.form,
                )
            }
        }
    }

    fun removePicked(uri: String) = local.update { it.copy(picked = it.picked.filterNot { f -> f.uri == uri }) }

    fun start() {
        val s = state.value
        val lib = s.selected ?: return
        if (!s.canStart) return
        viewModelScope.launch {
            local.update { it.copy(busy = true, error = null) }
            try {
                manager.start(lib.id, lib.name, s.picked, s.form.hints(s.kind))
                local.update { it.copy(picked = emptyList(), form = UploadForm(), message = "Upload started. It keeps going in the background.") }
                loadLists()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                local.update { it.copy(error = e.managementMessage()) }
            } finally {
                local.update { it.copy(busy = false) }
            }
        }
    }

    fun resume(sessionId: String) {
        manager.resume(sessionId)
        local.update { it.copy(message = "Carrying on with the upload.") }
    }

    /** The person picked files again for an unfinished upload. */
    fun resumeWith(session: UploadSession, uris: List<String>) {
        viewModelScope.launch {
            val files = withContext(Dispatchers.IO) { uris.mapNotNull { source.describe(it) } }
            val label = me.current().reachableLibraries.firstOrNull { it.id == session.libraryId }?.name ?: "Upload"
            val match = manager.resumeWith(session, label, files)
            val text = when {
                match.matched.isEmpty() -> "None of those files match this upload. Choose the same files again."
                match.unmatched.isNotEmpty() -> "Ignored, not part of that upload: ${match.unmatched.joinToString { it.name }}"
                else -> "Carrying on with the upload."
            }
            local.update { it.copy(message = text) }
        }
    }

    fun discard(sessionId: String) {
        viewModelScope.launch {
            try {
                manager.discard(sessionId)
                loadLists()
                local.update { it.copy(message = "Upload discarded.") }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                local.update { it.copy(error = e.managementMessage()) }
            }
        }
    }

    fun dismissRun(sessionId: String) = manager.forget(sessionId)

    fun deleteUploaded(id: String) {
        viewModelScope.launch {
            try {
                val res = api.deleteUploaded(id)
                local.update { s -> s.copy(uploaded = s.uploaded.filterNot { it.id == id }, message = "Removed. Freed ${formatBytes(res.freedBytes)}.") }
                me.refresh(force = true)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                local.update { it.copy(error = e.managementMessage()) }
            }
        }
    }

    /** A new library of the person's own (a "user library") to upload into. */
    fun createLibrary(name: String, kind: String, onDone: () -> Unit) {
        viewModelScope.launch {
            local.update { it.copy(busy = true, error = null) }
            try {
                val lib = api.createLibrary(CreateLibraryRequest(name.trim(), kind)).library
                me.refresh(force = true)
                local.update { it.copy(selectedLibraryId = lib.id, picked = emptyList(), message = "Library created.") }
                onDone()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                local.update { it.copy(error = e.managementMessage()) }
            } finally {
                local.update { it.copy(busy = false) }
            }
        }
    }

    fun messageShown() = local.update { it.copy(message = null, error = null) }
}
