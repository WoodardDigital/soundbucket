package com.woodarddigital.soundbucket.account

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AccountRepository
import com.woodarddigital.soundbucket.core.data.AuthRepository
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.PasskeyRepository
import com.woodarddigital.soundbucket.core.data.StepUpCancelledException
import com.woodarddigital.soundbucket.core.data.StepUpGate
import com.woodarddigital.soundbucket.core.data.StepUpPrompt
import com.woodarddigital.soundbucket.core.data.StepUpProof
import com.woodarddigital.soundbucket.core.data.preferencesPatch
import com.woodarddigital.soundbucket.core.model.PASSKEY_MAX
import com.woodarddigital.soundbucket.core.model.PasskeyView
import com.woodarddigital.soundbucket.core.model.SessionInfo
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.ErrorContext
import com.woodarddigital.soundbucket.core.network.managementMessage
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

/** The two-factor sheets. [Setup] holds the secret from `POST /api/me/totp/begin`; [Codes] shows recovery codes once. */
sealed interface TotpSheet {
    data object AskPasswordToEnable : TotpSheet
    data class Setup(val secret: String, val otpauthUri: String) : TotpSheet
    data class Codes(val codes: List<String>, val title: String) : TotpSheet
    data object Disable : TotpSheet
    data object AskPasswordForCodes : TotpSheet
}

data class AccountUiState(
    val me: MeSnapshot = MeSnapshot(),
    val offline: Boolean = false,
    val sessions: List<SessionInfo>? = null,
    val sessionsError: String? = null,
    val sheet: TotpSheet? = null,
    val busy: Boolean = false,
    /** An error to show inside the open form or card; cleared when it is shown again. */
    val error: String? = null,
    /** A short confirmation ("Saved."), shown once. */
    val message: String? = null,
    /** The server replied `totp_required`: it makes two-factor mandatory, so it can't be turned off. */
    val totpRequired: Boolean = false,
    val passwordChanged: Boolean = false,
    /** A failed "Libraries shown" save: shown next to those switches, not in the password form. */
    val shownError: String? = null,
    /** This phone can use passkeys (Android 14+). False hides the whole Passkeys section and every passkey option. */
    val passkeysOnDevice: Boolean = false,
    /** `GET /api/me/passkeys`: null until loaded (or on servers older than passkeys). */
    val passkeys: List<PasskeyView>? = null,
    val passkeyMax: Int = PASSKEY_MAX,
    /** An error to show in the Passkeys section. */
    val passkeyError: String? = null,
    /** A passkey was just added: the screen opens its name for renaming once. */
    val addedPasskey: PasskeyView? = null,
    /** Set while the step-up prompt for adding a passkey is open. */
    val stepUp: StepUpPrompt? = null,
) {
    /** Passkeys as the server sees them; null on older servers (no section then). */
    val passkeyServer get() = me.passkeys

    /** The Passkeys section is shown: this phone can do passkeys and the server knows about them. */
    val showPasskeys get() = passkeysOnDevice && passkeyServer != null

    /** Passkeys can be made and used here (the server has them on; Android 14+). */
    val passkeysUsable get() = showPasskeys && passkeyServer?.available == true

    val passkeyLimitReached get() = (passkeys?.size ?: 0) >= passkeyMax

    /** "Use a passkey instead" in the password and two-factor dialogs: the person has a passkey that works here. */
    val canProveWithPasskey get() = passkeysUsable && (passkeyServer?.count ?: 0) > 0
}

/**
 * Account and security: preferences (each saves at once through `PATCH /api/me/preferences`; the value on screen is the
 * server's, so a failed save simply shows the old one again), password, two-factor, sessions. Writes need a connection.
 */
@HiltViewModel
class AccountViewModel @Inject constructor(
    private val account: AccountRepository,
    private val auth: AuthRepository,
    private val meRepo: MeRepository,
    private val network: NetworkMonitor,
    /** Null in tests that do not cover passkeys: no Passkeys section and no passkey options then. */
    private val passkeys: PasskeyRepository? = null,
) : ViewModel() {
    private val local = MutableStateFlow(AccountUiState(passkeysOnDevice = passkeys?.supported == true))
    private val stepUpGate = StepUpGate(passkeys)

    val state: StateFlow<AccountUiState> = combine(meRepo.snapshot, local, network.online, stepUpGate.prompt) { me, l, online, prompt ->
        l.copy(me = me, offline = !online, stepUp = prompt)
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), AccountUiState())

    init {
        viewModelScope.launch {
            runCatching { meRepo.refresh(force = true) }
            if (local.value.passkeysOnDevice && meRepo.current().passkeys != null) loadPasskeys()
        }
        loadSessions()
    }

    // ---- passkeys ----

    fun loadPasskeys() {
        val repo = passkeys ?: return
        viewModelScope.launch {
            try {
                val r = repo.list()
                local.update { it.copy(passkeys = r.passkeys, passkeyMax = r.max, passkeyError = null) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                local.update { it.copy(passkeyError = e.managementMessage()) }
            }
        }
    }

    /**
     * "Add a passkey": a step-up (password and code, or a passkey the person already has), then the phone makes the
     * passkey and the server stores it under a suggested name, which the screen then offers to rename.
     */
    fun addPasskey() {
        val repo = passkeys ?: return
        if (local.value.busy || local.value.passkeyLimitReached) return
        passkeyCall {
            val options = stepUpGate.run { proof -> repo.registrationOptions(proof) }
            val added = repo.finishRegistration(options)
            local.update { s -> s.copy(passkeys = listOf(added) + s.passkeys.orEmpty(), addedPasskey = added, message = "Passkey added.") }
            account.refreshAccount()
        }
    }

    fun addedPasskeyShown() = local.update { it.copy(addedPasskey = null) }

    fun renamePasskey(id: String, name: String) {
        val repo = passkeys ?: return
        if (name.isBlank()) return
        passkeyCall {
            val renamed = repo.rename(id, name)
            local.update { s -> s.copy(passkeys = s.passkeys?.map { if (it.id == id) renamed else it }, message = "Saved.") }
        }
    }

    /** No step-up (the password keeps working). The screen has already asked for confirmation. */
    fun removePasskey(id: String) {
        val repo = passkeys ?: return
        passkeyCall {
            repo.remove(id)
            local.update { s -> s.copy(passkeys = s.passkeys?.filterNot { it.id == id }, message = "Passkey removed.") }
            account.refreshAccount()
        }
    }

    fun answerStepUp(proof: StepUpProof?) = stepUpGate.answer(proof)

    fun useStepUpPasskey() = stepUpGate.usePasskey()

    private fun passkeyCall(block: suspend () -> Unit) {
        viewModelScope.launch {
            if (!network.online.first()) {
                local.update { it.copy(passkeyError = "You're offline. Account changes need a connection.") }
                return@launch
            }
            local.update { it.copy(busy = true, passkeyError = null) }
            try {
                block()
            } catch (e: CancellationException) {
                throw e
            } catch (_: StepUpCancelledException) {
                // Closed the prompt: nothing changed.
            } catch (e: Exception) {
                // Null for a cancelled sheet: the person's own choice, nothing to say.
                val text = passkeys.let { if (it != null) it.message(e, ErrorContext.Generic) else e.managementMessage() }
                local.update { it.copy(passkeyError = text) }
            } finally {
                local.update { it.copy(busy = false) }
            }
        }
    }

    /**
     * Runs an account action with a fresh passkey proof in place of the password (and code): step-up options, the
     * phone's sheet, then [block]. A cancelled sheet says nothing.
     */
    private fun withPasskey(ctx: ErrorContext, onOk: () -> Unit, block: suspend (StepUpProof.Passkey) -> Unit) {
        val repo = passkeys ?: return
        run(ctx, onOk, mapError = { e -> repo.message(e, ctx) }) { block(repo.proof()) }
    }

    fun loadSessions() {
        viewModelScope.launch {
            try {
                val list = account.sessions()
                local.update { it.copy(sessions = list, sessionsError = null) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                local.update { it.copy(sessionsError = e.managementMessage()) }
            }
        }
    }

    /** Saves one or more preferences. [changes] use the API's key names; a null value clears a library choice. */
    fun setPreferences(vararg changes: Pair<String, Any?>) {
        if (local.value.busy) return
        run(ErrorContext.Generic, onOk = { local.update { s -> s.copy(message = "Saved.") } }) {
            account.updatePreferences(preferencesPatch(*changes))
        }
    }

    /**
     * Switch [libraryId] on or off for this account. The whole hidden list is sent (it replaces the stored one), built
     * from what the server last said; a failed save leaves the switch where it was, with the error shown.
     */
    fun setLibraryShown(libraryId: String, shown: Boolean) {
        val hidden = state.value.me.hiddenLibraries.map { it.id }.toMutableList()
        if (shown) hidden.remove(libraryId) else if (libraryId !in hidden) hidden.add(libraryId)
        if (local.value.busy) return
        viewModelScope.launch {
            if (!network.online.first()) {
                local.update { it.copy(shownError = "You're offline. Account changes need a connection.") }
                return@launch
            }
            local.update { it.copy(busy = true, shownError = null) }
            try {
                account.updatePreferences(preferencesPatch("hiddenLibraries" to JsonArray(hidden.map { JsonPrimitive(it) })))
                local.update { it.copy(message = "Saved.") }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                local.update { it.copy(shownError = e.managementMessage(ErrorContext.Generic)) }
            } finally {
                local.update { it.copy(busy = false) }
            }
        }
    }

    fun changePassword(current: String, new: String, confirm: String) {
        if (new != confirm) {
            local.update { it.copy(error = "The new passwords don't match.", passwordChanged = false) }
            return
        }
        run(ErrorContext.Password, onOk = {
            local.update { s -> s.copy(message = "Password updated. Your other devices and connected apps have been signed out.", passwordChanged = true) }
            loadSessions()
        }) { account.changePassword(current, new) }
    }

    /** "Use a passkey instead" of the current password. */
    fun changePasswordWithPasskey(new: String, confirm: String) {
        if (new != confirm) {
            local.update { it.copy(error = "The new passwords don't match.", passwordChanged = false) }
            return
        }
        withPasskey(ErrorContext.Password, onOk = {
            local.update { s -> s.copy(message = "Password updated. Your other devices and connected apps have been signed out.", passwordChanged = true) }
            loadSessions()
        }) { proof -> account.changePassword(null, new, proof) }
    }

    fun openSheet(sheet: TotpSheet?) = local.update { it.copy(sheet = sheet, error = null) }

    /** Step 1 of enabling: the password, then the secret and QR. */
    fun beginTotp(password: String) = run(ErrorContext.Password, onOk = {}) {
        val begin = auth.totpBegin(password)
        local.update { it.copy(sheet = TotpSheet.Setup(begin.secret, begin.otpauthUri)) }
    }

    fun beginTotpWithPasskey() = withPasskey(ErrorContext.Password, onOk = {}) { proof ->
        val begin = auth.totpBegin(null, proof)
        local.update { it.copy(sheet = TotpSheet.Setup(begin.secret, begin.otpauthUri)) }
    }

    fun confirmTotp(code: String) = run(ErrorContext.Totp, onOk = {}) {
        val codes = auth.totpConfirm(code)
        account.refreshAccount()
        local.update { it.copy(sheet = TotpSheet.Codes(codes, "Two-factor is on")) }
    }

    fun disableTotp(password: String, code: String) = run(ErrorContext.Totp, onOk = {
        local.update { s -> s.copy(sheet = null, message = "Two-factor is off.") }
    }) { account.disableTotp(password, code) }

    fun disableTotpWithPasskey() = withPasskey(ErrorContext.Totp, onOk = {
        local.update { s -> s.copy(sheet = null, message = "Two-factor is off.") }
    }) { proof -> account.disableTotp(null, null, proof) }

    fun regenerateCodesWithPasskey() = withPasskey(ErrorContext.Password, onOk = {}) { proof ->
        val codes = account.regenerateRecoveryCodes(null, null, proof)
        local.update { it.copy(sheet = TotpSheet.Codes(codes, "New recovery codes")) }
    }

    /** New codes need the password and a current authenticator code (the server's `code` field). */
    fun regenerateCodes(password: String, code: String) = run(ErrorContext.Password, onOk = {}) {
        val codes = account.regenerateRecoveryCodes(password, code)
        local.update { it.copy(sheet = TotpSheet.Codes(codes, "New recovery codes")) }
    }

    fun revokeSession(id: String) = run(ErrorContext.Generic, onOk = { local.update { s -> s.copy(message = "Signed that device out.") } }) {
        account.revokeSession(id)
        local.update { s -> s.copy(sessions = s.sessions?.filterNot { it.id == id }) }
    }

    fun messageShown() = local.update { it.copy(message = null) }

    private fun run(ctx: ErrorContext, onOk: () -> Unit, mapError: (suspend (Exception) -> String?)? = null, block: suspend () -> Unit) {
        viewModelScope.launch {
            if (!network.online.first()) {
                local.update { it.copy(error = "You're offline. Account changes need a connection.") }
                return@launch
            }
            local.update { it.copy(busy = true, error = null) }
            try {
                block()
                onOk()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // A cancelled passkey sheet maps to null: no error.
                val text = if (mapError != null) mapError(e) else e.managementMessage(ctx)
                local.update { it.copy(error = text, totpRequired = it.totpRequired || (e as? ApiException)?.code == "totp_required") }
            } finally {
                local.update { it.copy(busy = false) }
            }
        }
    }
}
