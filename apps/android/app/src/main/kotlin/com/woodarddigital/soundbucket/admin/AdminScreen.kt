package com.woodarddigital.soundbucket.admin

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.hilt.lifecycle.viewmodel.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.woodarddigital.soundbucket.common.KitConfirmDialog
import com.woodarddigital.soundbucket.common.KitLinkDialog
import com.woodarddigital.soundbucket.common.StepUpDialog
import com.woodarddigital.soundbucket.core.data.StepUpProof
import com.woodarddigital.soundbucket.core.designsystem.SbBanner
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.core.designsystem.SbChip
import com.woodarddigital.soundbucket.core.designsystem.SbEmptyState
import com.woodarddigital.soundbucket.core.designsystem.SbErrorState
import com.woodarddigital.soundbucket.core.designsystem.SbLoading
import com.woodarddigital.soundbucket.core.designsystem.SbScreenScaffold
import com.woodarddigital.soundbucket.core.model.CreateInviteRequest

/** What the admin screens can ask the view model to do. Defaults do nothing, so screenshots and tests pass a bare object. */
interface AdminCommands {
    fun refresh() {}
    fun selectTab(tab: AdminTab) {}
    fun selectUser(id: String?) {}
    fun messageShown() {}
    fun dismissLink() {}
    fun dismissWarnings() {}

    /** The step-up dialog's answer: a proof to try, or null for Cancel. */
    fun answerStepUp(proof: StepUpProof?) {}
    /** The step-up dialog's "Use a passkey instead". */
    fun useStepUpPasskey() {}
    fun updateUser(id: String, fields: Map<String, Any?>, saved: String = "Saved.") {}
    fun createUser(username: String, password: String, displayName: String?, isAdmin: Boolean, onCreated: () -> Unit = {}) {}
    fun resetPassword(id: String) {}
    fun resetTotp(id: String) {}
    fun revokeSessions(id: String) {}

    /** Loads [userId]'s passkeys under "Show passkeys" (null closes the list). */
    fun showPasskeys(userId: String?) {}
    fun removePasskey(userId: String, passkeyId: String) {}
    fun removeAllPasskeys(userId: String) {}
    fun setGrant(libraryId: String, userId: String, role: String, canDownload: Boolean, canUpload: Boolean) {}
    fun removeGrant(libraryId: String, userId: String) {}
    fun createInvite(request: CreateInviteRequest, onDone: () -> Unit = {}) {}
    fun revokeInvite(id: String) {}
    fun createLibrary(name: String, kind: String, prefix: String, onDone: () -> Unit = {}) {}
    fun renameLibrary(id: String, name: String, onDone: () -> Unit = {}) {}
    fun rescan(id: String, full: Boolean = false) {}
    fun abortUpload(id: String) {}
    fun openRemoval(libraryId: String, name: String) {}
    fun closeRemoval() {}
    fun removeLibrary() {}
    fun purgeLibrary() {}

    /** The delete sheet is on screen with the app started (or not): the purge is followed only while it is. */
    fun setRemovalVisible(visible: Boolean) {}
}

object NoAdminCommands : AdminCommands

object AdminTags {
    const val Forbidden = "admin_forbidden"
    const val FullRescan = "admin_full_rescan"
    fun tab(tab: AdminTab) = "admin_tab_${tab.name}"
    const val PasskeyCount = "admin_passkey_count"
    const val ShowPasskeys = "admin_show_passkeys"
    const val RemoveAllPasskeys = "admin_remove_all_passkeys"
    fun removePasskey(id: String) = "admin_remove_passkey_$id"
    fun user(id: String) = "admin_user_$id"
    const val ResetPassword = "admin_reset_password"
    const val ResetTotp = "admin_reset_totp"
    const val DeleteLibrary = "admin_delete_library"
    const val LibraryType = "admin_library_type"
}

@Composable
fun AdminScreen(onOpenQueue: () -> Unit, vm: AdminViewModel = hiltViewModel()) {
    val state by vm.state.collectAsStateWithLifecycle()
    AdminContent(state, vm, onOpenQueue)
}

/** The Admin tab: a row of sections and the one that is open. A user's detail replaces the list until Back. */
@Composable
fun AdminContent(state: AdminUiState, vm: AdminCommands, onOpenQueue: () -> Unit, modifier: Modifier = Modifier) {
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.message) {
        state.message?.let {
            snackbar.showSnackbar(it)
            vm.messageShown()
        }
    }
    val detail = state.selectedUser
    BackHandler(enabled = detail != null) { vm.selectUser(null) }
    SbScreenScaffold(
        title = detail?.shownName ?: "Admin", modifier = modifier,
        onBack = if (detail != null) ({ vm.selectUser(null) }) else null,
        onRefresh = if (state.overview != null && detail == null) ({ vm.refresh() }) else null,
        refreshing = state.refreshing,
    ) {
        when {
            state.forbidden -> SbEmptyState("Only admins can open this area.", modifier = Modifier.testTag(AdminTags.Forbidden))
            state.loading -> SbLoading()
            state.overview == null -> SbErrorState(state.error ?: "Couldn't load the admin area.", { vm.refresh() })
            detail != null -> UserDetail(state, detail, vm)
            else -> Column(Modifier.fillMaxSize()) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically,
                ) {
                    state.tabs.forEach { t -> SbChip(t.label, state.tab == t, { vm.selectTab(t) }, Modifier.testTag(AdminTags.tab(t))) }
                }
                if (state.error != null) SbBanner(state.error, kind = SbBannerKind.Error)
                if (state.warnings.isNotEmpty()) {
                    state.warnings.forEach { SbBanner(it) }
                    com.woodarddigital.soundbucket.common.KitTextAction("Dismiss", { vm.dismissWarnings() }, Modifier.padding(horizontal = 16.dp))
                }
                when (state.tab) {
                    AdminTab.Users -> UsersTab(state, vm)
                    AdminTab.Invites -> InvitesTab(state, vm)
                    AdminTab.Libraries -> LibrariesTab(state, vm)
                    AdminTab.Bandwidth -> BandwidthTab()
                    AdminTab.Requests -> RequestsTab(state, onOpenQueue)
                    AdminTab.Shares -> com.woodarddigital.soundbucket.shares.AdminSharesTab()
                    AdminTab.Audit -> AuditTab()
                }
            }
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
        state.link?.let { KitLinkDialog(it.title, it.note, it.link.url, onDismiss = { vm.dismissLink() }) }
        state.removal?.let { DeleteLibraryDialog(it, vm) }
        state.stepUp?.let { StepUpDialog(it, vm::answerStepUp, vm::useStepUpPasskey) }
    }
}

/** Shows [text] in a destructive confirm, then runs [onConfirm]. Used by the admin lists for the web's confirmations. */
@Composable
internal fun AdminConfirm(title: String, text: String, label: String, onConfirm: () -> Unit, onDismiss: () -> Unit) =
    KitConfirmDialog(title, text, label, { onConfirm(); onDismiss() }, onDismiss, destructive = true)
