package com.woodarddigital.soundbucket.auth

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AuthRepository
import com.woodarddigital.soundbucket.core.network.ErrorContext
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

enum class EnrolStep { Password, Scan, Codes }

data class EnrolUiState(
    val step: EnrolStep = EnrolStep.Password,
    val password: String = "",
    val secret: String = "",
    val otpauthUri: String = "",
    val code: String = "",
    val recoveryCodes: List<String> = emptyList(),
    val saved: Boolean = false,
    val loading: Boolean = false,
    val error: String? = null,
    val finished: Boolean = false,
) {
    val stepNumber get() = step.ordinal + 1
}

/**
 * Forced enrolment in a restricted session: password, then the authenticator secret and a first code, then the
 * ten recovery codes (shown once).
 */
@HiltViewModel
class EnrolViewModel @Inject constructor(private val auth: AuthRepository) : ViewModel() {
    private val _state = MutableStateFlow(EnrolUiState())
    val state: StateFlow<EnrolUiState> = _state

    fun onPassword(v: String) = _state.update { it.copy(password = v, error = null) }

    fun onCode(v: String) = _state.update { it.copy(code = v.filter(Char::isDigit).take(6), error = null) }

    fun onSaved(v: Boolean) = _state.update { it.copy(saved = v) }

    fun begin() {
        val s = _state.value
        if (s.loading || s.password.isEmpty()) return
        viewModelScope.launch {
            uiCall(ErrorContext.Password, { v -> _state.update { it.copy(loading = v) } }, { e -> _state.update { it.copy(error = e) } }) {
                val r = auth.totpBegin(s.password)
                _state.update { it.copy(step = EnrolStep.Scan, secret = r.secret, otpauthUri = r.otpauthUri, password = "") }
            }
        }
    }

    fun confirm() {
        val s = _state.value
        if (s.loading || s.code.length != 6) return
        viewModelScope.launch {
            uiCall(ErrorContext.Totp, { v -> _state.update { it.copy(loading = v) } }, { e -> _state.update { it.copy(error = e) } }) {
                val codes = auth.totpConfirm(s.code)
                _state.update { it.copy(step = EnrolStep.Codes, recoveryCodes = codes, code = "", secret = "", otpauthUri = "") }
            }
        }
    }

    /** Only after the person says the codes are saved. */
    fun finish() {
        if (_state.value.saved) _state.update { it.copy(finished = true) }
    }

    fun signOut(onDone: () -> Unit) {
        viewModelScope.launch {
            auth.signOut()
            onDone()
        }
    }
}
