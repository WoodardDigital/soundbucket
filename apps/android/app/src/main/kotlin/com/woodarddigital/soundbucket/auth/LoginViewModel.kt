package com.woodarddigital.soundbucket.auth

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AuthRepository
import com.woodarddigital.soundbucket.core.data.LoginOutcome
import com.woodarddigital.soundbucket.core.data.PasskeyRepository
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.isCleartext
import com.woodarddigital.soundbucket.core.network.ErrorContext
import okhttp3.HttpUrl
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Where a finished sign-in step leads. The screen navigates, then calls `consumeNav`. */
sealed interface AuthNav {
    data class Mfa(val challenge: String) : AuthNav

    /** Signed in. [mfaSetupRequired] sends the user to enrolment instead of home. */
    data class Done(val mfaSetupRequired: Boolean) : AuthNav
}

data class LoginUiState(
    val username: String = "",
    val password: String = "",
    val loading: Boolean = false,
    val error: String? = null,
    val nav: AuthNav? = null,
    /** The server this sign-in goes to (`host`, with a port and path prefix when there are any); empty until known. */
    val server: String = "",
    /** The saved server is plain http (debug builds only): the screen warns that the password is not encrypted in transit. */
    val cleartext: Boolean = false,
    /** Show "Sign in with a passkey": this phone is Android 14+ and the server says passkeys work there. */
    val passkeyAvailable: Boolean = false,
    /** A passkey sign-in is running (the phone's sheet, then the server). */
    val passkeyBusy: Boolean = false,
) {
    val canSubmit get() = username.isNotBlank() && password.isNotEmpty() && !loading && !passkeyBusy
    val canUsePasskey get() = passkeyAvailable && !loading && !passkeyBusy
}

@HiltViewModel
class LoginViewModel @Inject constructor(
    private val auth: AuthRepository,
    settings: ClientSettings,
    /** Null in tests that do not cover passkeys: the button then never shows. */
    private val passkeys: PasskeyRepository? = null,
) : ViewModel() {
    private val _state = MutableStateFlow(LoginUiState())
    val state: StateFlow<LoginUiState> = _state

    init {
        viewModelScope.launch {
            settings.serverUrl.collect { url -> _state.update { it.copy(server = url?.let(::serverLabel).orEmpty(), cleartext = url?.isCleartext() == true) } }
        }
        // Before Android 14 the server is not even asked: the button never shows there.
        if (passkeys?.supported == true) {
            viewModelScope.launch {
                val available = passkeys.serverPasskeys()?.available == true
                _state.update { it.copy(passkeyAvailable = available) }
            }
        }
    }

    fun onUsername(v: String) = _state.update { it.copy(username = v, error = null) }

    fun onPassword(v: String) = _state.update { it.copy(password = v, error = null) }

    fun consumeNav() = _state.update { it.copy(nav = null) }

    /**
     * Username-less sign-in with a passkey. Each tap fetches new options (a ceremony is single use, even after a failure
     * or a cancel). A cancel says nothing; success continues exactly like a password sign-in.
     */
    fun signInWithPasskey() {
        val repo = passkeys ?: return
        if (!_state.value.canUsePasskey) return
        viewModelScope.launch {
            _state.update { it.copy(passkeyBusy = true, error = null) }
            try {
                val r = repo.signIn()
                _state.update { it.copy(password = "", nav = AuthNav.Done(r.mfaSetupRequired)) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val text = repo.message(e, ErrorContext.Passkey)
                _state.update { it.copy(error = text) }
            } finally {
                _state.update { it.copy(passkeyBusy = false) }
            }
        }
    }

    fun submit() {
        val s = _state.value
        if (!s.canSubmit) return
        viewModelScope.launch {
            uiCall(ErrorContext.Login, { v -> _state.update { it.copy(loading = v) } }, { e -> _state.update { it.copy(error = e) } }) {
                val nav = when (val r = auth.login(s.username, s.password)) {
                    is LoginOutcome.MfaRequired -> AuthNav.Mfa(r.challenge)
                    is LoginOutcome.SignedIn -> AuthNav.Done(r.mfaSetupRequired)
                }
                // The password leaves memory state as soon as the server has accepted it.
                _state.update { it.copy(password = "", nav = nav) }
            }
        }
    }
}

/** `sb.example.com`, or `10.0.2.2:8080/sb` when the server has a port or a path prefix. */
fun serverLabel(url: HttpUrl): String {
    val defaultPort = if (url.scheme == "https") 443 else 80
    val port = if (url.port != defaultPort) ":${url.port}" else ""
    return url.host + port + url.encodedPath.trimEnd('/')
}
