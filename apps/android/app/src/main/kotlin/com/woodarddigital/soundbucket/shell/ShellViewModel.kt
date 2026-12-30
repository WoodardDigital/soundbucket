package com.woodarddigital.soundbucket.shell

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AuthRepository
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * Feeds [MainShell]: who the account is (for the Admin tab), whether the device is offline, and sign-out. The first
 * `GET /api/me` also saves the account's theme, as the A0 home did. A failed load (offline, server down) still opens the
 * shell, with the standard tabs, and tries again when the network comes back. A 401 or a 403 `mfa_setup_required` also
 * arrives as a session event, which the app root turns into navigation.
 */
@HiltViewModel
class ShellViewModel @Inject constructor(
    private val auth: AuthRepository,
    private val meRepo: com.woodarddigital.soundbucket.core.data.MeRepository,
    private val cleaner: com.woodarddigital.soundbucket.core.data.LocalDataCleaner,
    network: NetworkMonitor,
) : ViewModel() {
    private val _state = MutableStateFlow(ShellState())
    val state: StateFlow<ShellState> = _state

    val offline: StateFlow<Boolean> = network.online
        .map { !it }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), false)

    private var loading: Job? = null
    private var loaded = false

    init {
        load()
        // The tabs follow the cached account, so hiding or showing a library (Account > Libraries shown) updates them.
        viewModelScope.launch {
            meRepo.snapshot.collect { snap ->
                if (snap.loaded) _state.update { if (it.ready) it.copy(libraries = snap.libraries) else it }
            }
        }
        viewModelScope.launch {
            network.online.filter { it }.collect { if (!loaded) load() }
        }
    }

    fun load() {
        if (loading?.isActive == true) return
        loading = viewModelScope.launch {
            try {
                val me = auth.me()
                auth.rememberTheme(me)
                auth.rememberAccount(me)
                // `auth.me()` goes to the network only. Write the same answer to the cached account (Room) first, so
                // the collector in `init` never copies an older cached library list over this fresh one.
                runCatching { meRepo.refresh(force = true) }
                loaded = true
                _state.update {
                    ShellState(ready = true, isAdmin = me.isAdmin, libraries = me.libraries, needsEnrolment = me.mfaSetupRequired)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                _state.update { it.copy(ready = true) }
            }
        }
    }

    fun signOut(onDone: () -> Unit) {
        viewModelScope.launch {
            auth.signOut()
            cleaner.clearAll()
            onDone()
        }
    }
}
