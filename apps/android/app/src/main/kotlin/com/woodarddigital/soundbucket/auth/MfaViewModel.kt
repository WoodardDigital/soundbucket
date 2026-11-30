package com.woodarddigital.soundbucket.auth

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.navigation.toRoute
import com.woodarddigital.soundbucket.core.data.AuthRepository
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.ErrorContext
import com.woodarddigital.soundbucket.nav.MfaRoute
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class MfaUiState(
    val useRecovery: Boolean = false,
    val code: String = "",
    val recoveryCode: String = "",
    val loading: Boolean = false,
    val error: String? = null,
    /** The challenge expired or ran out of attempts: the only way on is back to the password step. */
    val expired: Boolean = false,
    val done: AuthNav.Done? = null,
) {
    val canSubmit get() = !loading && (if (useRecovery) recoveryCode.isNotBlank() else code.length == 6)
}

@HiltViewModel
class MfaViewModel @Inject constructor(
    private val auth: AuthRepository,
    savedState: SavedStateHandle,
) : ViewModel() {
    private val challenge = savedState.toRoute<MfaRoute>().challenge
    private val _state = MutableStateFlow(MfaUiState())
    val state: StateFlow<MfaUiState> = _state

    fun onCode(v: String) = _state.update { it.copy(code = v.filter(Char::isDigit).take(6), error = null) }

    fun onRecovery(v: String) = _state.update { it.copy(recoveryCode = v, error = null) }

    fun toggleRecovery() = _state.update { it.copy(useRecovery = !it.useRecovery, error = null) }

    fun consumeDone() = _state.update { it.copy(done = null) }

    fun submit() {
        val s = _state.value
        if (!s.canSubmit) return
        viewModelScope.launch {
            uiCall(ErrorContext.Mfa, { v -> _state.update { it.copy(loading = v) } }, { e -> _state.update { it.copy(error = e) } }) {
                try {
                    val r = if (s.useRecovery) {
                        auth.loginMfa(challenge, recoveryCode = s.recoveryCode.trim())
                    } else {
                        auth.loginMfa(challenge, code = s.code)
                    }
                    _state.update { it.copy(done = AuthNav.Done(r.mfaSetupRequired)) }
                } catch (e: ApiException) {
                    if (e.code == "invalid_challenge") _state.update { it.copy(expired = true) }
                    throw e
                }
            }
        }
    }
}
