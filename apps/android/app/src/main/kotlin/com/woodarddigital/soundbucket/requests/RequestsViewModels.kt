package com.woodarddigital.soundbucket.requests

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import androidx.navigation.toRoute
import com.woodarddigital.soundbucket.core.data.RequestsRepository
import com.woodarddigital.soundbucket.core.data.requestMessage
import com.woodarddigital.soundbucket.core.model.MusicRequestView
import com.woodarddigital.soundbucket.core.model.RequestSearchResult
import com.woodarddigital.soundbucket.core.model.RequestsConfig
import com.woodarddigital.soundbucket.nav.NewMusicRequest
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class MyRequestsUiState(
    val loading: Boolean = true,
    /** The routes are off (404) or the account can't use requests. */
    val unavailable: Boolean = false,
    val config: RequestsConfig? = null,
    val rows: List<MusicRequestView> = emptyList(),
    val nextCursor: String? = null,
    val loadingMore: Boolean = false,
    val error: String? = null,
    val busyId: String? = null,
    val message: String? = null,
)

/** "My requests": the caller's own and followed requests, newest first, with Cancel while a request still waits for approval. */
@HiltViewModel
class MyRequestsViewModel @Inject constructor(private val requests: RequestsRepository) : ViewModel() {
    private val _state = MutableStateFlow(MyRequestsUiState())
    val state: StateFlow<MyRequestsUiState> = _state

    init {
        load()
    }

    fun load() {
        viewModelScope.launch {
            _state.update { it.copy(loading = it.rows.isEmpty(), error = null) }
            try {
                val config = requests.config()
                if (config == null || !config.enabled) {
                    _state.update { it.copy(loading = false, unavailable = true, config = config) }
                    return@launch
                }
                val page = requests.list(mine = true)
                _state.update { it.copy(loading = false, unavailable = false, config = config, rows = page.requests, nextCursor = page.nextCursor) }
                // Seen: the ready badge on Music and Library counts only what becomes ready after this.
                requests.markSeen()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, error = e.requestMessage()) }
            }
        }
    }

    fun loadMore() {
        val cursor = _state.value.nextCursor ?: return
        if (_state.value.loadingMore) return
        viewModelScope.launch {
            _state.update { it.copy(loadingMore = true) }
            try {
                val page = requests.list(mine = true, cursor = cursor)
                _state.update { it.copy(loadingMore = false, rows = it.rows + page.requests, nextCursor = page.nextCursor) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loadingMore = false, error = e.requestMessage()) }
            }
        }
    }

    fun cancel(id: String) {
        viewModelScope.launch {
            _state.update { it.copy(busyId = id) }
            try {
                val updated = requests.cancel(id)
                _state.update { s -> s.copy(busyId = null, rows = s.rows.map { if (it.id == id) updated else it }, message = "Request cancelled") }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(busyId = null, message = e.requestMessage()) }
            }
        }
    }

    /** Removes the row here and on the server. */
    fun delete(id: String) {
        viewModelScope.launch {
            _state.update { it.copy(busyId = id) }
            try {
                requests.delete(id)
                _state.update { s -> s.copy(busyId = null, rows = s.rows.filterNot { it.id == id }, message = "Request deleted") }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(busyId = null, message = e.requestMessage()) }
            }
        }
    }

    fun messageShown() = _state.update { it.copy(message = null) }
}

data class NewRequestUiState(
    val query: String = "",
    val config: RequestsConfig? = null,
    val configKnown: Boolean = false,
    val searching: Boolean = false,
    val results: List<RequestSearchResult>? = null,
    val error: String? = null,
    val offline: Boolean = false,
    /** The album the person tapped, waiting for "Request" in the confirm sheet. */
    val confirm: RequestSearchResult? = null,
    val creating: Boolean = false,
    val message: String? = null,
) {
    val canRequest: Boolean get() = config?.let { it.enabled && it.canRequest } ?: false
    val needsApproval: Boolean get() = config?.mode == "approval"
    val remaining: Int? get() = config?.remainingToday
    val tooShort: Boolean get() = query.trim().length < 2
}

/** Search and request an album (Lidarr): search 350 ms after typing stops, a confirm sheet, then `POST /api/requests`. */
@HiltViewModel
class NewRequestViewModel internal constructor(
    initialQuery: String,
    private val requests: RequestsRepository,
    private val network: NetworkMonitor,
    private val debounceMs: Long,
) : ViewModel() {
    @Inject constructor(savedState: SavedStateHandle, requests: RequestsRepository, network: NetworkMonitor) :
        this(savedState.toRoute<NewMusicRequest>().q, requests, network, 350L)

    private val _state = MutableStateFlow(NewRequestUiState(query = initialQuery))
    val state: StateFlow<NewRequestUiState> = _state
    private val cache = HashMap<String, List<RequestSearchResult>>()
    private var searchJob: Job? = null

    init {
        refreshConfig()
        if (initialQuery.trim().length >= 2) setQuery(initialQuery)
    }

    private fun refreshConfig() {
        viewModelScope.launch {
            try {
                val config = requests.config()
                _state.update { it.copy(config = config, configKnown = true) }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Unknown (offline): the search still tells the story.
            }
        }
    }

    fun setQuery(text: String) {
        searchJob?.cancel()
        _state.update { it.copy(query = text, error = null) }
        val term = text.trim()
        if (term.length < 2) {
            _state.update { it.copy(results = null, searching = false) }
            return
        }
        cache[term]?.let { hit ->
            _state.update { it.copy(results = hit, searching = false, offline = false) }
            return
        }
        searchJob = viewModelScope.launch {
            if (!network.online.first()) {
                _state.update { it.copy(offline = true, searching = false, results = null) }
                return@launch
            }
            _state.update { it.copy(searching = true, offline = false) }
            delay(debounceMs)
            try {
                val results = requests.search(term)
                cache[term] = results
                _state.update { it.copy(results = results, searching = false) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(searching = false, error = e.requestMessage(), results = null) }
            }
        }
    }

    fun ask(result: RequestSearchResult?) = _state.update { it.copy(confirm = result) }

    /** The confirm sheet's button. A request someone else already has is joined (no quota used). */
    fun confirm() {
        val target = _state.value.confirm ?: return
        viewModelScope.launch {
            _state.update { it.copy(creating = true) }
            try {
                val res = requests.create(target.mbid)
                val text = when {
                    res.joined -> "Someone already asked for this. You'll see it here too."
                    res.request.status == "pending_approval" -> "Asked. Your admin will take a look."
                    else -> "Requested. We'll fetch it for you."
                }
                cache.clear()
                _state.update { s ->
                    s.copy(
                        creating = false, confirm = null, message = text,
                        results = s.results?.map { if (it.mbid == target.mbid) it.copy(request = com.woodarddigital.soundbucket.core.model.RequestRef(res.request.id, res.request.status)) else it },
                    )
                }
                refreshConfig()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val quota = (e as? com.woodarddigital.soundbucket.core.network.ApiException)?.code == "request_quota"
                _state.update { it.copy(creating = false, confirm = null, message = e.requestMessage()) }
                if (quota) refreshConfig()
            }
        }
    }

    fun messageShown() = _state.update { it.copy(message = null) }
}

data class QueueUiState(
    val tab: QueueTab = QueueTab.Waiting,
    val loading: Boolean = true,
    val rows: List<MusicRequestView> = emptyList(),
    val hasMore: Boolean = false,
    val loadingMore: Boolean = false,
    val unavailable: Boolean = false,
    val canApprove: Boolean = true,
    val error: String? = null,
    val busyId: String? = null,
    val message: String? = null,
)

/** The approver queue (`/admin/requests`): four tabs, each a few statuses, with approve, reject, retry and cancel. */
@HiltViewModel
class AdminRequestsViewModel @Inject constructor(private val requests: RequestsRepository) : ViewModel() {
    private val _state = MutableStateFlow(QueueUiState())
    val state: StateFlow<QueueUiState> = _state
    private var cursors: Map<String, String?> = emptyMap()

    init {
        load(QueueTab.Waiting)
    }

    fun selectTab(tab: QueueTab) = load(tab)

    fun load(tab: QueueTab = _state.value.tab, quiet: Boolean = false) {
        viewModelScope.launch {
            _state.update { it.copy(tab = tab, loading = !quiet, error = null, rows = if (quiet) it.rows else emptyList()) }
            try {
                val config = requests.config()
                if (config == null || !config.enabled) {
                    _state.update { it.copy(loading = false, unavailable = true) }
                    return@launch
                }
                if (config.canApprove != true) {
                    _state.update { it.copy(loading = false, canApprove = false) }
                    return@launch
                }
                val pages = tab.statuses.map { it to requests.list(mine = false, status = it) }
                if (_state.value.tab != tab) return@launch
                cursors = pages.associate { (s, p) -> s to p.nextCursor }
                val rows = pages.flatMap { it.second.requests }.sortedWith(compareByDescending<MusicRequestView> { it.createdAt }.thenByDescending { it.id })
                _state.update { it.copy(loading = false, rows = rows, hasMore = cursors.values.any { c -> c != null }) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loading = false, error = e.requestMessage()) }
            }
        }
    }

    fun loadMore() {
        val s = _state.value
        if (s.loadingMore || cursors.values.none { it != null }) return
        viewModelScope.launch {
            _state.update { it.copy(loadingMore = true) }
            try {
                val more = cursors.filterValues { it != null }.map { (status, cursor) -> status to requests.list(mine = false, status = status, cursor = cursor) }
                cursors = cursors + more.associate { (st, p) -> st to p.nextCursor }
                _state.update { cur ->
                    val ids = cur.rows.map { it.id }.toSet()
                    val merged = (cur.rows + more.flatMap { it.second.requests }.filter { it.id !in ids })
                        .sortedWith(compareByDescending<MusicRequestView> { it.createdAt }.thenByDescending { it.id })
                    cur.copy(loadingMore = false, rows = merged, hasMore = cursors.values.any { c -> c != null })
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(loadingMore = false, error = e.requestMessage()) }
            }
        }
    }

    fun approve(id: String) = act(id, "Approved") { requests.approve(id) }
    fun reject(id: String, reason: String?) = act(id, "Rejected") { requests.reject(id, reason) }
    fun retry(id: String) = act(id, "Trying again") { requests.retry(id) }
    fun cancel(id: String) = act(id, "Request cancelled") { requests.cancel(id) }

    fun delete(id: String) {
        viewModelScope.launch {
            _state.update { it.copy(busyId = id) }
            try {
                requests.delete(id)
                _state.update { s -> s.copy(busyId = null, rows = s.rows.filterNot { it.id == id }, message = "Request deleted") }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(busyId = null, message = e.requestMessage()) }
            }
        }
    }

    private fun act(id: String, done: String, call: suspend () -> MusicRequestView) {
        viewModelScope.launch {
            _state.update { it.copy(busyId = id) }
            try {
                call()
                _state.update { it.copy(busyId = null, message = done) }
                load(_state.value.tab, quiet = true)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(busyId = null, message = e.requestMessage()) }
            }
        }
    }

    fun messageShown() = _state.update { it.copy(message = null) }
}
