package com.woodarddigital.soundbucket.core.network

import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow

enum class SessionEvent {
    /** A request with our token got 401: the token is already cleared, go to login. */
    Unauthorized,

    /** 403 `mfa_setup_required`: the session is restricted, go to enrolment. */
    MfaSetupRequired,
}

/** Carries session problems seen by the network layer to the navigation. */
class SessionEvents {
    private val _events = MutableSharedFlow<SessionEvent>(extraBufferCapacity = 8, onBufferOverflow = BufferOverflow.DROP_OLDEST)
    val events: SharedFlow<SessionEvent> = _events

    fun emit(event: SessionEvent) {
        _events.tryEmit(event)
    }
}
