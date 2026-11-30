package com.woodarddigital.soundbucket.admin

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.AdminRepository
import com.woodarddigital.soundbucket.core.model.AdminUsage
import com.woodarddigital.soundbucket.core.model.AdminUser
import com.woodarddigital.soundbucket.core.model.AuditEvent
import com.woodarddigital.soundbucket.core.network.managementMessage
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class BandwidthUiState(val loading: Boolean = true, val usage: AdminUsage? = null, val error: String? = null)

/** The Bandwidth tab: `GET /api/admin/usage`, loaded when the tab opens. */
@HiltViewModel
class BandwidthViewModel @Inject constructor(private val admin: AdminRepository) : ViewModel() {
    private val _state = MutableStateFlow(BandwidthUiState())
    val state: StateFlow<BandwidthUiState> = _state

    init {
        load()
    }

    fun load() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true, error = null) }
            try {
                val usage = admin.usage()
                _state.update { BandwidthUiState(false, usage) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, error = e.managementMessage()) }
            }
        }
    }
}

data class AuditUiState(
    val loading: Boolean = true,
    val events: List<AuditEvent> = emptyList(),
    val nextBefore: Long? = null,
    val action: String? = null,
    val user: AdminUser? = null,
    val users: List<AdminUser> = emptyList(),
    val error: String? = null,
    val loadingMore: Boolean = false,
)

/** The audit log (`GET /api/admin/audit`): newest first, filtered by action and by the person it is about, paged with `before`. */
@HiltViewModel
class AuditViewModel @Inject constructor(private val admin: AdminRepository) : ViewModel() {
    private val _state = MutableStateFlow(AuditUiState())
    val state: StateFlow<AuditUiState> = _state

    init {
        viewModelScope.launch {
            val users = runCatching { admin.overview().users }.getOrDefault(emptyList())
            _state.update { it.copy(users = users) }
        }
        load()
    }

    fun setAction(action: String?) {
        _state.update { it.copy(action = action) }
        load()
    }

    fun setUser(user: AdminUser?) {
        _state.update { it.copy(user = user) }
        load()
    }

    fun load() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true, error = null) }
            try {
                val s = _state.value
                val page = admin.audit(s.action, s.user?.id, before = null)
                _state.update { it.copy(loading = false, events = page.events, nextBefore = page.nextBefore) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, error = e.managementMessage()) }
            }
        }
    }

    fun loadMore() {
        val s = _state.value
        val before = s.nextBefore ?: return
        if (s.loadingMore) return
        viewModelScope.launch {
            _state.update { it.copy(loadingMore = true) }
            try {
                val page = admin.audit(s.action, s.user?.id, before)
                _state.update { it.copy(loadingMore = false, events = it.events + page.events, nextBefore = page.nextBefore) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loadingMore = false, error = e.managementMessage()) }
            }
        }
    }
}
