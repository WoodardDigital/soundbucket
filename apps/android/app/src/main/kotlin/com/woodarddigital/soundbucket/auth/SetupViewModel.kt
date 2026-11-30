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

data class SetupUiState(
    val token: String = "",
    val username: String = "",
    val displayName: String = "",
    val password: String = "",
    val loading: Boolean = false,
    val error: String? = null,
    val done: AuthNav.Done? = null,
) {
    val canSubmit get() = !loading && token.isNotBlank() && username.isNotBlank() && password.isNotEmpty()
}

/** First-run setup: creates the first admin with the token from the server log or `soundbucket setup-token`. */
@HiltViewModel
class SetupViewModel @Inject constructor(private val auth: AuthRepository) : ViewModel() {
    private val _state = MutableStateFlow(SetupUiState())
    val state: StateFlow<SetupUiState> = _state

    fun onToken(v: String) = _state.update { it.copy(token = v, error = null) }

    fun onUsername(v: String) = _state.update { it.copy(username = v, error = null) }

    fun onDisplayName(v: String) = _state.update { it.copy(displayName = v, error = null) }

    fun onPassword(v: String) = _state.update { it.copy(password = v, error = null) }

    fun consumeDone() = _state.update { it.copy(done = null) }

    fun submit() {
        val s = _state.value
        if (!s.canSubmit) return
        viewModelScope.launch {
            uiCall(ErrorContext.Setup, { v -> _state.update { it.copy(loading = v) } }, { e -> _state.update { it.copy(error = e) } }) {
                val r = auth.setup(s.token, s.username, s.password, s.displayName)
                _state.update { it.copy(password = "", done = AuthNav.Done(r.mfaSetupRequired)) }
            }
        }
    }
}
