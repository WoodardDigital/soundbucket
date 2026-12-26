package com.woodarddigital.soundbucket.admin

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AdminOverview
import com.woodarddigital.soundbucket.core.data.AdminRepository
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.PasskeyRepository
import com.woodarddigital.soundbucket.core.data.ShareLink
import com.woodarddigital.soundbucket.core.data.StepUpCancelledException
import com.woodarddigital.soundbucket.core.data.StepUpGate
import com.woodarddigital.soundbucket.core.data.StepUpPrompt
import com.woodarddigital.soundbucket.core.data.StepUpProof
import com.woodarddigital.soundbucket.core.model.AdminGrant
import com.woodarddigital.soundbucket.core.model.AdminLidarrStatus
import com.woodarddigital.soundbucket.core.model.AdminUploadsResponse
import com.woodarddigital.soundbucket.core.model.CreateInviteRequest
import com.woodarddigital.soundbucket.core.model.LibraryRemoval
import com.woodarddigital.soundbucket.core.model.PasskeyView
import com.woodarddigital.soundbucket.core.model.PurgeProgress
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.managementMessage
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.withContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

enum class AdminTab(val label: String) { Users("Users"), Invites("Invites"), Libraries("Libraries"), Bandwidth("Bandwidth"), Requests("Requests"), Shares("Shares"), Audit("Audit") }

/** What a link dialog shows after "Reset password" or "Create invite". */
data class LinkDialog(val title: String, val note: String, val link: ShareLink)

/** "Show passkeys" on a user's detail: their passkeys, loaded on demand. */
data class AdminPasskeysUi(val userId: String, val passkeys: List<PasskeyView>? = null, val error: String? = null)

/** The delete sheet of one library: what the delete would do, and the purge while it runs. */
data class RemovalUi(
    val libraryId: String,
    val name: String,
    val removal: LibraryRemoval? = null,
    val loading: Boolean = true,
    val busy: Boolean = false,
    val error: String? = null,
    val progress: PurgeProgress? = null,
    val done: Boolean = false,
)

data class AdminUiState(
    /** True while the first load runs (and nothing is known yet). */
    val loading: Boolean = true,
    val refreshing: Boolean = false,
    val error: String? = null,
    /** The account is not a server admin, so nothing is loaded (the web says "Only admins can open this area."). */
    val forbidden: Boolean = false,
    val tab: AdminTab = AdminTab.Users,
    val overview: AdminOverview? = null,
    val uploads: AdminUploadsResponse? = null,
    /** `GET /api/admin/lidarr` answered; null with [requestsEnabled] false means the routes are not mounted (404). */
    val lidarr: AdminLidarrStatus? = null,
    val requestsEnabled: Boolean = false,
    val driveEnabled: Boolean = false,
    val selectedUserId: String? = null,
    val busy: Boolean = false,
    /** A failure to show inside the form or dialog that caused it. */
    val dialogError: String? = null,
    val message: String? = null,
    val link: LinkDialog? = null,
    val removal: RemovalUi? = null,
    val warnings: List<String> = emptyList(),
    /** The signed-in admin's own id: their own row has no password or two-factor reset (the server refuses it). */
    val selfId: String? = null,
    /** Set while the step-up dialog is open (see [StepUpGate]). */
    val stepUp: StepUpPrompt? = null,
    /** The open passkey list of the selected user. */
    val passkeys: AdminPasskeysUi? = null,
) {
    val tabs: List<AdminTab> get() = AdminTab.entries.filter { it != AdminTab.Requests || requestsEnabled }
    val selectedUser get() = overview?.users?.firstOrNull { it.id == selectedUserId }
}

/**
 * Users, invites, libraries (with grants, removal and uploads in progress) and the Lidarr card, as the web's `/admin`.
 * Everything here is server-admin only: the screen is gated on `GET /api/me` and on the server's `403 admin_required`.
 * Bandwidth and the audit log have their own view models (they load on demand).
 */
@HiltViewModel
class AdminViewModel @Inject constructor(
    private val admin: AdminRepository,
    private val me: MeRepository,
    /** Null in tests that do not cover passkeys: the step-up then never offers one, and the passkey actions do nothing. */
    private val passkeys: PasskeyRepository? = null,
) : ViewModel(), AdminCommands {
    private val local = MutableStateFlow(AdminUiState())
    private var purgeJob: Job? = null

    /** Set by the delete sheet from its lifecycle: true while it is shown and the app is started. */
    private val removalVisible = MutableStateFlow(false)

    private val stepUpGate = StepUpGate(passkeys)

    val state: StateFlow<AdminUiState> = combine(me.snapshot, local, stepUpGate.prompt) { snap, l, prompt ->
        l.copy(
            forbidden = l.forbidden || (snap.loaded && snap.user?.isAdmin != true), driveEnabled = snap.driveAvailable || l.driveEnabled,
            selfId = snap.user?.id, stepUp = prompt,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), AdminUiState())

    init {
        viewModelScope.launch {
            runCatching { me.refresh() }
            val snap = me.current()
            if (snap.loaded && snap.user?.isAdmin != true) {
                local.update { it.copy(loading = false, forbidden = true) }
            } else {
                load()
            }
        }
    }

    override fun refresh() {
        viewModelScope.launch { load() }
    }

    private suspend fun load() {
        local.update { it.copy(refreshing = it.overview != null, error = null) }
        try {
            val overview = admin.overview()
            val uploads = runCatching { admin.uploads() }.getOrNull()
            val lidarr = try {
                admin.lidarr()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            local.update {
                it.copy(
                    loading = false, refreshing = false, overview = overview, uploads = uploads,
                    lidarr = lidarr, requestsEnabled = lidarr != null,
                    tab = if (it.tab == AdminTab.Requests && lidarr == null) AdminTab.Users else it.tab,
                )
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if ((e as? ApiException)?.code == "admin_required") {
                local.update { it.copy(loading = false, refreshing = false, forbidden = true) }
            } else {
                local.update { it.copy(loading = false, refreshing = false, error = e.managementMessage()) }
            }
        }
    }

    override fun selectTab(tab: AdminTab) = local.update { it.copy(tab = tab, dialogError = null) }

    override fun selectUser(id: String?) = local.update { it.copy(selectedUserId = id, dialogError = null, passkeys = null) }

    override fun messageShown() = local.update { it.copy(message = null) }

    override fun dismissLink() = local.update { it.copy(link = null) }

    override fun dismissWarnings() = local.update { it.copy(warnings = emptyList()) }

    override fun answerStepUp(proof: StepUpProof?) = stepUpGate.answer(proof)

    override fun useStepUpPasskey() = stepUpGate.usePasskey()

    // ---- users ----

    /** Saves the given fields of a user. [fields] use the server's keys; null clears (label, Drive cap, requests per day). */
    override fun updateUser(id: String, fields: Map<String, Any?>, saved: String) = act(onOk = {
        local.update { s -> s.copy(message = saved) }
    }) {
        // Promoting to admin asks for the password again; other changes never reach the prompt.
        val updated = stepUpGate.run { proof -> admin.updateUser(id, fields, proof) }
        local.update { s -> s.copy(overview = s.overview?.let { o -> o.copy(users = o.users.map { u -> if (u.id == id) updated else u }) }) }
    }

    override fun createUser(username: String, password: String, displayName: String?, isAdmin: Boolean, onCreated: () -> Unit) = act(onOk = {
        local.update { s -> s.copy(message = "User created.") }
        onCreated()
    }) {
        val user = stepUpGate.run { proof -> admin.createUser(username, password, displayName, isAdmin, proof) }
        local.update { s -> s.copy(overview = s.overview?.let { o -> o.copy(users = o.users + user) }) }
    }

    override fun resetPassword(id: String) = act(onOk = {}) {
        val link = stepUpGate.run { proof -> admin.resetPassword(id, proof) }
        // Resets never touch passkeys (they are removed separately), so say so when the person has some.
        val keys = local.value.overview?.users?.firstOrNull { it.id == id }?.passkeyCount ?: 0
        val note = "The link works once and expires in 24 hours. There is no email: send it to the person yourself." +
            if (keys > 0) " " + passkeysKeptText(keys) else ""
        local.update { it.copy(link = LinkDialog("Password reset link", note, link)) }
    }

    override fun resetTotp(id: String) = act(onOk = { local.update { s -> s.copy(message = "Two-factor reset. Their sessions ended.") } }) {
        stepUpGate.run { proof -> admin.resetTotp(id, proof) }
        refreshOverviewQuietly()
    }

    override fun revokeSessions(id: String) = act(onOk = {}) {
        val n = admin.revokeSessions(id)
        local.update { it.copy(message = if (n == 1) "Ended 1 session." else "Ended $n sessions.") }
    }

    // ---- passkeys ----

    override fun showPasskeys(userId: String?) {
        val repo = passkeys
        if (userId == null || repo == null) {
            local.update { it.copy(passkeys = null) }
            return
        }
        local.update { it.copy(passkeys = AdminPasskeysUi(userId)) }
        viewModelScope.launch {
            try {
                val list = repo.adminList(userId)
                local.update { s -> s.copy(passkeys = s.passkeys?.takeIf { it.userId == userId }?.copy(passkeys = list, error = null)) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                local.update { s -> s.copy(passkeys = s.passkeys?.takeIf { it.userId == userId }?.copy(error = e.managementMessage())) }
            }
        }
    }

    override fun removePasskey(userId: String, passkeyId: String) = act(onOk = { local.update { s -> s.copy(message = "Passkey removed.") } }) {
        checkNotNull(passkeys).adminRemove(userId, passkeyId)
        local.update { s ->
            s.copy(
                passkeys = s.passkeys?.let { p -> p.copy(passkeys = p.passkeys?.filterNot { it.id == passkeyId }) },
                overview = s.overview?.withPasskeyCount(userId) { n -> (n - 1).coerceAtLeast(0) },
            )
        }
    }

    override fun removeAllPasskeys(userId: String) = act(onOk = {}) {
        val n = checkNotNull(passkeys).adminRemoveAll(userId)
        local.update { s ->
            s.copy(
                passkeys = s.passkeys?.let { p -> p.copy(passkeys = emptyList()) },
                overview = s.overview?.withPasskeyCount(userId) { 0 },
                message = if (n == 1) "Removed 1 passkey." else "Removed $n passkeys.",
            )
        }
    }

    // ---- grants ----

    override fun setGrant(libraryId: String, userId: String, role: String, canDownload: Boolean, canUpload: Boolean) = act(onOk = {}) {
        val grant = admin.setGrant(libraryId, userId, role, canDownload, canUpload)
        local.update { s -> s.copy(overview = s.overview?.withGrant(libraryId, grant)) }
    }

    override fun removeGrant(libraryId: String, userId: String) = act(onOk = {}) {
        admin.removeGrant(libraryId, userId)
        local.update { s -> s.copy(overview = s.overview?.withoutGrant(libraryId, userId)) }
    }

    // ---- invites ----

    override fun createInvite(request: CreateInviteRequest, onDone: () -> Unit) = act(onOk = onDone) {
        val link = stepUpGate.run { proof -> admin.createInvite(request, proof) }
        local.update {
            it.copy(link = LinkDialog("Invite link", "The link is shown once. Share it with the person you are inviting.", link))
        }
        refreshOverviewQuietly()
    }

    override fun revokeInvite(id: String) = act(onOk = { local.update { s -> s.copy(message = "Invite revoked.") } }) {
        admin.revokeInvite(id)
        refreshOverviewQuietly()
    }

    // ---- libraries ----

    override fun createLibrary(name: String, kind: String, prefix: String, onDone: () -> Unit) = act(onOk = onDone) {
        val warnings = admin.createLibrary(name, kind, prefix)
        local.update { it.copy(message = "Library created.", warnings = warnings) }
        refreshOverviewQuietly()
    }

    override fun renameLibrary(id: String, name: String, onDone: () -> Unit) = act(onOk = onDone) {
        admin.renameLibrary(id, name)
        local.update { it.copy(message = "Renamed.") }
        refreshOverviewQuietly()
    }

    // Not through act(): a failed scan has no dialog to show its error in, so it goes to the screen message.
    override fun rescan(id: String, full: Boolean) {
        viewModelScope.launch {
            val text = try {
                val started = admin.scan(id, full)
                when {
                    !started && full -> "A scan is already running. Start the full rescan again once it finishes."
                    !started -> "A scan is already running."
                    full -> "Full rescan started."
                    else -> "Scan started."
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                e.managementMessage()
            }
            local.update { it.copy(message = text) }
        }
    }

    override fun abortUpload(id: String) = act(onOk = { local.update { s -> s.copy(message = "Upload aborted.") } }) {
        admin.abortUpload(id)
        val uploads = runCatching { admin.uploads() }.getOrNull()
        local.update { it.copy(uploads = uploads ?: it.uploads) }
    }

    // ---- removing a library ----

    override fun openRemoval(libraryId: String, name: String) {
        purgeJob?.cancel()
        local.update { it.copy(removal = RemovalUi(libraryId, name)) }
        viewModelScope.launch {
            try {
                val removal = admin.removal(libraryId)
                local.update { s -> s.copy(removal = s.removal?.copy(removal = removal, loading = false, progress = removal.state?.let { st -> progressOf(libraryId, name, st) })) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                local.update { s -> s.copy(removal = s.removal?.copy(loading = false, error = e.managementMessage())) }
            }
        }
    }

    override fun closeRemoval() {
        purgeJob?.cancel()
        local.update { it.copy(removal = null) }
    }

    /** "Remove from SoundBucket": database rows only. The caller has already made the person type the name. */
    override fun removeLibrary() {
        val r = local.value.removal ?: return
        viewModelScope.launch {
            local.update { it.copy(removal = r.copy(busy = true, error = null)) }
            try {
                val warnings = admin.removeLibrary(r.libraryId)
                local.update { it.copy(removal = null, message = "Removed from SoundBucket.", warnings = warnings) }
                refreshOverviewQuietly()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                local.update { s -> s.copy(removal = s.removal?.copy(busy = false, error = e.managementMessage())) }
            }
        }
    }

    override fun setRemovalVisible(visible: Boolean) {
        removalVisible.value = visible
    }

    /**
     * "Delete files too": starts the purge and follows it until it is done or has failed. The polls start at one a second
     * and slow down to one every [PURGE_POLL_MAX_MS]; they pause while the sheet is hidden or the app is in the background
     * ([setRemovalVisible]) and stop after [PURGE_MAX_POLLS] (the purge carries on on the server; opening the sheet again
     * shows where it is).
     */
    override fun purgeLibrary() {
        val r = local.value.removal ?: return
        purgeJob?.cancel()
        purgeJob = viewModelScope.launch {
            local.update { it.copy(removal = r.copy(busy = true, error = null)) }
            try {
                var progress = admin.startPurge(r.libraryId, r.name)
                local.update { s -> s.copy(removal = s.removal?.copy(progress = progress)) }
                var wait = PURGE_POLL_MS
                var polls = 0
                while (progress.state == "running") {
                    if (polls++ >= PURGE_MAX_POLLS) {
                        local.update { s -> s.copy(removal = s.removal?.copy(busy = false, error = PURGE_STILL_RUNNING)) }
                        return@launch
                    }
                    removalVisible.first { it }
                    withContext(Dispatchers.Default) { delay(wait) }
                    removalVisible.first { it }
                    wait = (wait * 3 / 2).coerceAtMost(PURGE_POLL_MAX_MS)
                    progress = admin.purgeJob(progress.jobId)
                    local.update { s -> s.copy(removal = s.removal?.copy(progress = progress)) }
                }
                if (progress.state == "done") {
                    local.update { it.copy(removal = null, message = "Library and files deleted.") }
                    refreshOverviewQuietly()
                } else {
                    local.update { s -> s.copy(removal = s.removal?.copy(busy = false)) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                local.update { s -> s.copy(removal = s.removal?.copy(busy = false, error = e.managementMessage())) }
            }
        }
    }

    private fun progressOf(id: String, name: String, st: com.woodarddigital.soundbucket.core.model.PurgeState) =
        PurgeProgress(st.jobId, id, name, st.state, st.total, st.deleted, st.remaining, st.failedObjects, st.error)

    // ---- plumbing ----

    private suspend fun refreshOverviewQuietly() {
        try {
            val overview = admin.overview()
            val uploads = runCatching { admin.uploads() }.getOrNull()
            local.update { it.copy(overview = overview, uploads = uploads ?: it.uploads) }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // The change went through; the list refreshes on the next pull.
        }
    }

    private fun act(onOk: () -> Unit, block: suspend () -> Unit) {
        viewModelScope.launch {
            local.update { it.copy(busy = true, dialogError = null) }
            try {
                block()
                onOk()
            } catch (e: CancellationException) {
                throw e
            } catch (_: StepUpCancelledException) {
                // The person closed the prompt: nothing changed, nothing to say.
            } catch (e: Exception) {
                local.update { it.copy(dialogError = e.managementMessage()) }
            } finally {
                local.update { it.copy(busy = false) }
            }
        }
    }

    companion object {
        const val PURGE_POLL_MS = 1_000L
        const val PURGE_POLL_MAX_MS = 10_000L
        const val PURGE_MAX_POLLS = 120
        const val PURGE_STILL_RUNNING = "Still deleting on the server. Open this again later to see how far it got."
    }
}

internal fun AdminOverview.withPasskeyCount(userId: String, change: (Int) -> Int): AdminOverview =
    copy(users = users.map { u -> if (u.id == userId) u.copy(passkeyCount = change(u.passkeyCount ?: 0)) else u })

/** The admin password and two-factor resets do not remove passkeys (D4); the reset link box says so. */
fun passkeysKeptText(n: Int): String = if (n == 1) "This does not remove their passkey." else "This does not remove their $n passkeys."

internal fun AdminOverview.withGrant(libraryId: String, grant: AdminGrant): AdminOverview {
    val g = grants[libraryId].orEmpty().filterNot { it.userId == grant.userId } + grant.copy(libraryId = libraryId)
    return copy(grants = grants + (libraryId to g))
}

internal fun AdminOverview.withoutGrant(libraryId: String, userId: String): AdminOverview =
    copy(grants = grants + (libraryId to grants[libraryId].orEmpty().filterNot { it.userId == userId }))
