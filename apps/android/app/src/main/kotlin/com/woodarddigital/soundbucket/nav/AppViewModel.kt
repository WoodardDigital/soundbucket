package com.woodarddigital.soundbucket.nav

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AuthRepository
import com.woodarddigital.soundbucket.core.data.parseInviteLink
import com.woodarddigital.soundbucket.core.data.parseResetLink
import com.woodarddigital.soundbucket.core.designsystem.SchemeChoice
import com.woodarddigital.soundbucket.core.designsystem.ThemeChoice
import com.woodarddigital.soundbucket.core.designsystem.ThemeName
import com.woodarddigital.soundbucket.core.network.SessionEvent
import com.woodarddigital.soundbucket.core.network.SessionEvents
import com.woodarddigital.soundbucket.auth.serverLabel
import com.woodarddigital.soundbucket.core.network.asBase
import com.woodarddigital.soundbucket.core.network.normalizeServerUrl
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

@HiltViewModel
class AppViewModel @Inject constructor(
    private val auth: AuthRepository,
    events: SessionEvents,
) : ViewModel() {
    val sessionEvents: SharedFlow<SessionEvent> = events.events

    /** The look to draw: the account's last saved choice, or Modern until there is one. */
    val theme: StateFlow<ThemeChoice> = auth.themeChoice
        .map { (theme, scheme) -> ThemeChoice(ThemeName.fromId(theme), SchemeChoice.fromId(scheme)) }
        .stateIn(viewModelScope, SharingStarted.Eagerly, ThemeChoice())

    /** Where the app starts, decided once from what is stored. Null while that is being read. */
    val startRoute: StateFlow<Any?> = MutableStateFlow<Any?>(null).also { out ->
        viewModelScope.launch {
            val server = auth.serverUrl.first()
            val token = auth.signedIn.first()
            out.value = when {
                server == null -> ServerRoute
                token -> HomeRoute
                else -> LoginRoute()
            }
        }
    }

    private val _inviteTarget = MutableStateFlow<String?>(null)

    /** An invite code from a link, once the server it names is saved. The root consumes it. */
    val inviteTarget: StateFlow<String?> = _inviteTarget

    fun consumeInvite() {
        _inviteTarget.value = null
    }

    private val _resetTarget = MutableStateFlow<String?>(null)

    /** A password reset token from a link, once the server it names is saved. The root consumes it. */
    val resetTarget: StateFlow<String?> = _resetTarget

    fun consumeReset() {
        _resetTarget.value = null
    }

    private val _serverPrompt = MutableStateFlow<ServerLinkPrompt?>(null)

    /** A link that names a server this app is not using: nothing is saved until the person confirms. */
    val serverPrompt: StateFlow<ServerLinkPrompt?> = _serverPrompt

    fun dismissServerPrompt() {
        _serverPrompt.value = null
    }

    /** "Use this server": checks it is a SoundBucket server, saves it, then continues to the invite or reset screen. */
    fun confirmServerPrompt() {
        val prompt = _serverPrompt.value ?: return
        viewModelScope.launch {
            try {
                auth.checkServer(prompt.server)
            } catch (e: Exception) {
                _serverPrompt.value = prompt.copy(error = "Couldn't reach ${prompt.host} as a SoundBucket server.")
                return@launch
            }
            _serverPrompt.value = null
            when (prompt.kind) {
                LinkKind.Invite -> _inviteTarget.value = prompt.value
                LinkKind.Reset -> _resetTarget.value = prompt.value
            }
        }
    }

    /**
     * Handles a link the app was opened with: a reset link, or an invite (which a signed-in account ignores). A link never
     * saves a server by itself: when it names another server than the saved one (or none is saved) the person is asked first
     * ([serverPrompt]), and a signed-in account never switches servers through a link.
     */
    fun onLink(uri: String?) {
        val reset = parseResetLink(uri)
        if (reset != null) {
            handle(LinkKind.Reset, reset.token, reset.server, ignoreWhenSignedIn = false)
            return
        }
        val link = parseInviteLink(uri)?.takeIf { uri?.contains("://") == true } ?: return
        handle(LinkKind.Invite, link.code, link.server, ignoreWhenSignedIn = true)
    }

    private fun handle(kind: LinkKind, value: String, linkedServer: String?, ignoreWhenSignedIn: Boolean) {
        viewModelScope.launch {
            val signedIn = auth.signedIn.first()
            if (signedIn && ignoreWhenSignedIn) return@launch
            val current = auth.serverUrl.first()?.asBase()
            when (val d = decideLinkServer(linkedServer, current, signedIn)) {
                LinkDecision.Ignore -> Unit
                LinkDecision.Proceed -> when (kind) {
                    LinkKind.Invite -> _inviteTarget.value = value
                    LinkKind.Reset -> _resetTarget.value = value
                }
                is LinkDecision.Confirm -> _serverPrompt.value = ServerLinkPrompt(d.server, hostLabel(d.server), kind, value)
            }
        }
    }
}

enum class LinkKind { Invite, Reset }

/** The question "This link is for <host>. Use this server?", with what to do once the person says yes. */
data class ServerLinkPrompt(val server: String, val host: String, val kind: LinkKind, val value: String, val error: String? = null)

sealed interface LinkDecision {
    /** Drop the link. */
    data object Ignore : LinkDecision

    /** The link is for the server already saved: go on. */
    data object Proceed : LinkDecision

    /** The link is for [server], which is not the saved one: ask before saving it. */
    data class Confirm(val server: String) : LinkDecision
}

/**
 * Decides what a link that names [linkedServer] (or none) may do when [currentServer] is saved. Pure: it never saves anything.
 * A signed-in account never switches servers through a link; with no server saved, a link without one has nowhere to go.
 */
fun decideLinkServer(linkedServer: String?, currentServer: String?, signedIn: Boolean): LinkDecision {
    if (linkedServer == null) return if (currentServer == null) LinkDecision.Ignore else LinkDecision.Proceed
    val linked = normalizeServerUrl(linkedServer)?.asBase() ?: return LinkDecision.Ignore
    if (linked == currentServer) return LinkDecision.Proceed
    return if (signedIn) LinkDecision.Ignore else LinkDecision.Confirm(linked)
}

/** `host` or `host:port/prefix` of a server base URL, as shown to the person. */
fun hostLabel(server: String): String = normalizeServerUrl(server)?.let(::serverLabel) ?: server
