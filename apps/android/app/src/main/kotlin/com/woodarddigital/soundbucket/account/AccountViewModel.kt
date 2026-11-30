package com.woodarddigital.soundbucket.account

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AccountRepository
import com.woodarddigital.soundbucket.core.data.AuthRepository
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.preferencesPatch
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
)

/**
 * Account and security: preferences (each saves at once through `PATCH /api/me/preferences`; the value on screen is the
 * server's, so a failed save simply shows the old one again), password, two-factor, sessions. Writes need a connection.
 */
@HiltViewModel
class AccountViewModel @Inject constructor(
    private val account: AccountRepository,
    private val auth: AuthRepository,
    meRepo: MeRepository,
    private val network: NetworkMonitor,
) : ViewModel() {
    private val local = MutableStateFlow(AccountUiState())

    val state: StateFlow<AccountUiState> = combine(meRepo.snapshot, local, network.online) { me, l, online ->
        l.copy(me = me, offline = !online)
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), AccountUiState())

    init {
        viewModelScope.launch { runCatching { meRepo.refresh(force = true) } }
        loadSessions()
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

    fun openSheet(sheet: TotpSheet?) = local.update { it.copy(sheet = sheet, error = null) }

    /** Step 1 of enabling: the password, then the secret and QR. */
    fun beginTotp(password: String) = run(ErrorContext.Password, onOk = {}) {
        val begin = auth.totpBegin(password)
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

    fun regenerateCodes(password: String) = run(ErrorContext.Password, onOk = {}) {
        val codes = account.regenerateRecoveryCodes(password)
        local.update { it.copy(sheet = TotpSheet.Codes(codes, "New recovery codes")) }
    }

    fun revokeSession(id: String) = run(ErrorContext.Generic, onOk = { local.update { s -> s.copy(message = "Signed that device out.") } }) {
        account.revokeSession(id)
        local.update { s -> s.copy(sessions = s.sessions?.filterNot { it.id == id }) }
    }

    fun messageShown() = local.update { it.copy(message = null) }

    private fun run(ctx: ErrorContext, onOk: () -> Unit, block: suspend () -> Unit) {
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
                local.update { it.copy(error = e.managementMessage(ctx), totpRequired = it.totpRequired || (e as? ApiException)?.code == "totp_required") }
            } finally {
                local.update { it.copy(busy = false) }
            }
        }
    }
}
