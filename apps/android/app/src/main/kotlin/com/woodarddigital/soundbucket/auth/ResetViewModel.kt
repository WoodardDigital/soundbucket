package com.woodarddigital.soundbucket.auth

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AuthRepository
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.ErrorContext
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class ResetUiState(
    val password: String = "",
    val confirm: String = "",
    val loading: Boolean = false,
    val error: String? = null,
    /** The link is bad, used or expired (410 `invalid_reset_token`): the form gives way to the "link has expired" page. */
    val expired: Boolean = false,
    val done: Boolean = false,
    /** The server this password will be set on (`host`, plus port and prefix when there are any); empty until known. */
    val server: String = "",
) {
    val mismatch get() = confirm.isNotEmpty() && confirm != password
    val canSubmit get() = !loading && password.isNotEmpty() && confirm == password
}

/** The set-password page behind a reset link, the same flow as `apps/web/src/routes/reset/[token]`. */
@HiltViewModel
class ResetViewModel @Inject constructor(
    private val auth: AuthRepository,
    savedState: SavedStateHandle,
) : ViewModel() {
    // Navigation stores a route's arguments in the handle under their names (see [ResetRoute]).
    private val token = savedState.get<String>("token").orEmpty()
    private val _state = MutableStateFlow(ResetUiState(expired = token.isEmpty()))
    val state: StateFlow<ResetUiState> = _state

    init {
        viewModelScope.launch {
            auth.serverUrl.collect { url -> _state.update { it.copy(server = url?.let(::serverLabel).orEmpty()) } }
        }
    }

    fun onPassword(v: String) = _state.update { it.copy(password = v, error = null) }

    fun onConfirm(v: String) = _state.update { it.copy(confirm = v, error = null) }

    fun consumeDone() = _state.update { it.copy(done = false) }

    fun submit() {
        val s = _state.value
        if (!s.canSubmit) return
        viewModelScope.launch {
            uiCall(ErrorContext.Password, { v -> _state.update { it.copy(loading = v) } }, { e -> _state.update { it.copy(error = e) } }) {
                try {
                    auth.resetPassword(token, s.password)
                    _state.update { it.copy(password = "", confirm = "", done = true) }
                } catch (e: ApiException) {
                    if (e.status == 410 || e.code == "invalid_reset_token") _state.update { it.copy(expired = true) } else throw e
                }
            }
        }
    }
}
