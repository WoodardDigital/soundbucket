package com.woodarddigital.soundbucket.auth

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.navigation.toRoute
import com.woodarddigital.soundbucket.core.data.AuthRepository
import com.woodarddigital.soundbucket.core.data.PasskeyRepository
import com.woodarddigital.soundbucket.core.data.parseInviteLink
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.ErrorContext
import com.woodarddigital.soundbucket.nav.InviteRoute
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class InviteUiState(
    /** What the person typed or pasted: a code or a whole invite link. */
    val codeInput: String = "",
    /** Set once the server says the invite is valid; the account form shows from then on. */
    val validCode: String? = null,
    val username: String = "",
    val displayName: String = "",
    val password: String = "",
    val loading: Boolean = false,
    val error: String? = null,
    val done: AuthNav.Done? = null,
    /** The server this invite will be accepted on (`host`, plus port and prefix when there are any); empty until known. */
    val server: String = "",
) {
    val canCheck get() = !loading && codeInput.isNotBlank()
    val canAccept get() = !loading && validCode != null && username.isNotBlank() && password.isNotEmpty()
}

@HiltViewModel
class InviteViewModel @Inject constructor(
    private val auth: AuthRepository,
    savedState: SavedStateHandle,
    /** Null in tests that do not cover passkeys: no offer then. */
    private val passkeys: PasskeyRepository? = null,
) : ViewModel() {
    private val _state = MutableStateFlow(InviteUiState())
    val state: StateFlow<InviteUiState> = _state
    private var pendingDone: AuthNav.Done? = null
    private val passkeyOffer = PasskeyOfferFlow(passkeys, viewModelScope) { _state.update { it.copy(done = pendingDone) } }

    /** The one-time "Add a passkey" screen; null when it is not showing. */
    val offer: StateFlow<PasskeyOfferUi?> = passkeyOffer.ui

    fun addPasskey() = passkeyOffer.add()

    fun offerDone() = passkeyOffer.done()

    init {
        viewModelScope.launch {
            auth.serverUrl.collect { url -> _state.update { it.copy(server = url?.let(::serverLabel).orEmpty()) } }
        }
        savedState.toRoute<InviteRoute>().code?.let { code ->
            _state.update { it.copy(codeInput = code) }
            checkCode()
        }
    }

    fun onCodeInput(v: String) = _state.update { it.copy(codeInput = v, error = null) }

    fun onUsername(v: String) = _state.update { it.copy(username = v, error = null) }

    fun onDisplayName(v: String) = _state.update { it.copy(displayName = v, error = null) }

    fun onPassword(v: String) = _state.update { it.copy(password = v, error = null) }

    fun consumeDone() = _state.update { it.copy(done = null) }

    /** Checks the invite without using it. */
    fun checkCode() {
        val link = parseInviteLink(_state.value.codeInput)
        if (link == null) {
            _state.update { it.copy(error = "That doesn't look like an invite code or link.") }
            return
        }
        viewModelScope.launch {
            uiCall(ErrorContext.Invite, { v -> _state.update { it.copy(loading = v) } }, { e -> _state.update { it.copy(error = e) } }) {
                if (auth.inviteIsValid(link.code)) {
                    _state.update { it.copy(validCode = link.code) }
                } else {
                    _state.update { it.copy(error = "This invite is no longer valid.") }
                }
            }
        }
    }

    fun accept() {
        val s = _state.value
        val code = s.validCode ?: return
        if (!s.canAccept) return
        viewModelScope.launch {
            uiCall(ErrorContext.Invite, { v -> _state.update { it.copy(loading = v) } }, { e -> _state.update { it.copy(error = e) } }) {
                try {
                    val r = auth.acceptInvite(code, s.username, s.password, s.displayName)
                    pendingDone = AuthNav.Done(r.mfaSetupRequired)
                    _state.update { it.copy(password = "") }
                    passkeyOffer.begin(s.password, restricted = r.mfaSetupRequired)
                } catch (e: ApiException) {
                    // The invite itself is gone: start over from the code step.
                    if (e.code.startsWith("invite_")) _state.update { it.copy(validCode = null) }
                    throw e
                }
            }
        }
    }
}
