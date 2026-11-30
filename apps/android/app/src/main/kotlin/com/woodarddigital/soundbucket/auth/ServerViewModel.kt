package com.woodarddigital.soundbucket.auth

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AuthRepository
import com.woodarddigital.soundbucket.core.network.DEFAULT_SERVER_URL
import com.woodarddigital.soundbucket.core.network.ErrorContext
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

enum class AfterServer { Login, Setup }

data class ServerUiState(
    val url: String = DEFAULT_SERVER_URL,
    val loading: Boolean = false,
    val error: String? = null,
    /** Set when the server answered; the screen navigates and clears it. */
    val next: AfterServer? = null,
    val serverVersion: String? = null,
)

@HiltViewModel
class ServerViewModel @Inject constructor(private val auth: AuthRepository) : ViewModel() {
    private val _state = MutableStateFlow(ServerUiState())
    val state: StateFlow<ServerUiState> = _state

    fun onUrl(v: String) = _state.update { it.copy(url = v, error = null) }

    fun consumeNext() = _state.update { it.copy(next = null) }

    fun check() {
        if (_state.value.loading) return
        viewModelScope.launch {
            uiCall(ErrorContext.Generic, { v -> _state.update { it.copy(loading = v) } }, { e -> _state.update { it.copy(error = e) } }) {
                val r = auth.checkServer(_state.value.url)
                _state.update {
                    it.copy(url = r.baseUrl, serverVersion = r.version, next = if (r.setupRequired) AfterServer.Setup else AfterServer.Login)
                }
            }
        }
    }
}
