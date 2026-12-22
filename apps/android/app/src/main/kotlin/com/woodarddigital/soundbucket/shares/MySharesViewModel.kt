package com.woodarddigital.soundbucket.shares

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.SharesRepository
import com.woodarddigital.soundbucket.core.model.AdminShareOut
import com.woodarddigital.soundbucket.core.model.ShareOut
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class MySharesState(
    val loading: Boolean = true,
    val shares: List<ShareOut> = emptyList(),
    val enabled: Boolean = true,
    val ttlDays: Int = 30,
    /** A load that failed with nothing to show. */
    val error: String? = null,
    val offline: Boolean = false,
    /** Ids being revoked. */
    val revoking: Set<String> = emptySet(),
    /** A one-off line for the snackbar. */
    val message: String? = null,
)

/** "My shares": the member's active links (`GET /api/shares`) with Revoke. Needs the server; offline it says so. */
@HiltViewModel
class MySharesViewModel @Inject constructor(private val shares: SharesRepository) : ViewModel() {
    private val _state = MutableStateFlow(MySharesState())
    val state: StateFlow<MySharesState> = _state.asStateFlow()

    init {
        load()
    }

    fun load() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true, error = null, offline = false) }
            try {
                val mine = shares.mine()
                _state.update { it.copy(loading = false, shares = mine.shares, enabled = mine.limits.enabled, ttlDays = mine.limits.ttlDays) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val offline = (e as? com.woodarddigital.soundbucket.core.network.ApiException)?.isNetwork == true
                _state.update { it.copy(loading = false, offline = offline, error = if (it.shares.isEmpty()) ShareText.error(e) else null) }
            }
        }
    }

    fun revoke(id: String) {
        if (id in _state.value.revoking) return
        _state.update { it.copy(revoking = it.revoking + id) }
        viewModelScope.launch {
            try {
                shares.revoke(id)
                _state.update { it.copy(shares = it.shares.filterNot { s -> s.id == id }, revoking = it.revoking - id, message = "Link revoked. It no longer works.") }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(revoking = it.revoking - id, message = ShareText.revokeError(e)) }
            }
        }
    }

    fun messageShown() = _state.update { it.copy(message = null) }
}

data class AdminSharesState(
    val loading: Boolean = true,
    val shares: List<AdminShareOut> = emptyList(),
    val nextCursor: String? = null,
    val loadingMore: Boolean = false,
    val error: String? = null,
    val revoking: Set<String> = emptySet(),
    val message: String? = null,
)

/** Admin → Shares: everyone's active links, newest first, paged, with Revoke. */
@HiltViewModel
class AdminSharesViewModel @Inject constructor(private val shares: SharesRepository) : ViewModel() {
    private val _state = MutableStateFlow(AdminSharesState())
    val state: StateFlow<AdminSharesState> = _state.asStateFlow()

    init {
        load()
    }

    fun load() {
        viewModelScope.launch {
            _state.update { it.copy(loading = true, error = null) }
            try {
                val page = shares.adminList()
                _state.update { it.copy(loading = false, shares = page.shares, nextCursor = page.nextCursor) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, error = ShareText.error(e)) }
            }
        }
    }

    fun loadMore() {
        val cursor = _state.value.nextCursor ?: return
        if (_state.value.loadingMore) return
        viewModelScope.launch {
            _state.update { it.copy(loadingMore = true) }
            try {
                val page = shares.adminList(cursor = cursor)
                _state.update { it.copy(loadingMore = false, shares = it.shares + page.shares, nextCursor = page.nextCursor) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loadingMore = false, message = ShareText.error(e)) }
            }
        }
    }

    fun revoke(id: String) {
        if (id in _state.value.revoking) return
        _state.update { it.copy(revoking = it.revoking + id) }
        viewModelScope.launch {
            try {
                shares.revoke(id)
                _state.update { it.copy(shares = it.shares.filterNot { s -> s.id == id }, revoking = it.revoking - id, message = "Link revoked.") }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(revoking = it.revoking - id, message = ShareText.revokeError(e)) }
            }
        }
    }

    fun messageShown() = _state.update { it.copy(message = null) }
}
