package com.woodarddigital.soundbucket.requests

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.RequestsRepository
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** The Requests entry on Music and Library: shown when this person may request albums, with how many became ready. */
data class RequestsBadge(val ready: Int = 0)

/**
 * Feeds the Requests entry points, like the web's `requestsStore.loadBadges`: null while requests are off for this
 * account. Screens call [refresh] when they come back into view, so opening My requests clears the count.
 */
@HiltViewModel
class RequestsBadgeViewModel @Inject constructor(
    private val me: MeRepository,
    private val requests: RequestsRepository,
) : ViewModel() {
    private val ready = MutableStateFlow(0)

    val badge: StateFlow<RequestsBadge?> = combine(me.snapshot, ready) { snap, n -> if (snap.requestsAvailable) RequestsBadge(n) else null }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), null)

    fun refresh() {
        viewModelScope.launch {
            ready.value = if (me.current().requestsAvailable) requests.readyCount() else 0
        }
    }
}

/** The badge words: "1 ready", "3 ready". */
fun requestsReadyText(n: Int): String = "$n ready"
