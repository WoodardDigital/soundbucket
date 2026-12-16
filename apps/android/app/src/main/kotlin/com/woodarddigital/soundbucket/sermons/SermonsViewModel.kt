package com.woodarddigital.soundbucket.sermons

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.books.BooksBanner
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.data.SermonListQuery
import com.woodarddigital.soundbucket.core.data.SermonsRepository
import com.woodarddigital.soundbucket.core.database.dao.SermonStatus
import com.woodarddigital.soundbucket.core.designsystem.SbBannerKind
import com.woodarddigital.soundbucket.shell.NetworkMonitor
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** What the last list request said. */
sealed interface SermonsRefresh {
    data object Loading : SermonsRefresh
    data object Idle : SermonsRefresh
    data object Offline : SermonsRefresh
    data class Failed(val code: String) : SermonsRefresh
}

private fun RefreshResult.toRefresh(): SermonsRefresh = when (this) {
    is RefreshResult.Ok -> SermonsRefresh.Idle
    RefreshResult.Offline -> SermonsRefresh.Offline
    is RefreshResult.Error -> SermonsRefresh.Failed(code)
}

private fun SermonsRefresh.errorText(): String? = when (this) {
    SermonsRefresh.Offline -> SERMONS_ERROR_NETWORK
    is SermonsRefresh.Failed -> SERMONS_ERROR_OTHER
    else -> null
}

/**
 * The Sermons tab: one long list, newest first. Preacher and series chips (from the server's facets), a search box and
 * the status chips are the query; each new query refreshes page one (TTL-aware) and the list pages on demand
 * ([loadMore]). Cached rows come from Room, so the list keeps working offline (where "All" means what is downloaded).
 */
@HiltViewModel
class SermonsViewModel internal constructor(
    private val sermons: SermonsRepository,
    network: NetworkMonitor,
    debounceMs: Long,
) : ViewModel() {
    @Inject constructor(sermons: SermonsRepository, network: NetworkMonitor) :
        this(sermons, network, SEARCH_DEBOUNCE_MS)

    private val queryText = MutableStateFlow("")
    private val appliedQuery = MutableStateFlow("")
    private val status = MutableStateFlow(SermonStatus.ALL)
    private val preacher = MutableStateFlow<String?>(null)
    private val series = MutableStateFlow<String?>(null)
    private val refresh = MutableStateFlow<SermonsRefresh>(SermonsRefresh.Loading)
    private val loadingMore = MutableStateFlow(false)
    private val pulling = MutableStateFlow(false)
    private var manualJob: Job? = null
    private var moreJob: Job? = null

    /** Offline, "All" means what is on this phone: only downloaded sermons can play, so only they are listed. */
    private val effectiveStatus = combine(status, network.online) { picked, online ->
        if (!online && picked == SermonStatus.ALL) SermonStatus.DOWNLOADED else picked
    }.distinctUntilChanged()

    private val query = combine(preacher, series, appliedQuery, effectiveStatus) { p, s, q, st ->
        SermonListQuery(preacherId = p, seriesId = s, query = q.ifEmpty { null }, status = st)
    }.distinctUntilChanged()

    private var current = SermonListQuery()

    @OptIn(ExperimentalCoroutinesApi::class)
    private val rows = query.flatMapLatest { q ->
        combine(sermons.observeList(q), sermons.observePaging(q)) { list, _ -> list }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private val facets = preacher.flatMapLatest { sermons.observeFacets(it) }

    val state: StateFlow<SermonsUiState> = combine(
        combine(preacher, series, queryText, status, facets) { p, s, text, st, f ->
            SermonsUiState(preachers = f.preachers, series = f.series, preacherId = p, seriesId = s, query = text, status = st)
        },
        rows,
        combine(refresh, loadingMore, pulling, network.online) { r, more, pull, online -> Quad(r, more, pull, online) },
    ) { base, list, (last, more, pull, online) ->
        val phase = when {
            list.isNotEmpty() -> SermonsPhase.Content
            last == SermonsRefresh.Loading -> SermonsPhase.Loading
            last.errorText() != null && online -> SermonsPhase.Error
            else -> SermonsPhase.Empty
        }
        base.copy(
            sermons = list,
            phase = phase,
            errorMessage = if (phase == SermonsPhase.Error) last.errorText() else null,
            loading = last == SermonsRefresh.Loading || more,
            banner = if (phase == SermonsPhase.Content) banner(last, online) else null,
            refreshing = pull,
            offline = !online,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), SermonsUiState())

    private data class Quad<A, B, C, D>(val a: A, val b: B, val c: C, val d: D)

    init {
        viewModelScope.launch {
            @OptIn(FlowPreview::class)
            queryText.debounce(debounceMs).collect { appliedQuery.value = it.trim() }
        }
        viewModelScope.launch {
            query.collectLatest { q ->
                current = q
                loadFirstPage(q, force = false)
            }
        }
        viewModelScope.launch {
            network.online.filter { it }.collect {
                val last = refresh.value
                if (last is SermonsRefresh.Offline || last is SermonsRefresh.Failed) loadFirstPage(current, force = false)
            }
        }
    }

    private fun banner(last: SermonsRefresh, deviceOnline: Boolean): BooksBanner? = when (last) {
        SermonsRefresh.Offline -> if (deviceOnline) BooksBanner(SERMONS_BANNER_OFFLINE, SbBannerKind.Offline) else null
        is SermonsRefresh.Failed -> BooksBanner(SERMONS_BANNER_ERROR, SbBannerKind.Error)
        else -> null
    }

    private suspend fun loadFirstPage(q: SermonListQuery, force: Boolean) {
        refresh.value = SermonsRefresh.Loading
        refresh.value = sermons.refreshList(q, force).toRefresh()
    }

    fun setQuery(text: String) {
        queryText.value = text
    }

    fun setStatus(value: SermonStatus) {
        status.value = value
    }

    /** [id] null is "All preachers". A series that does not belong to the new preacher is cleared. */
    fun pickPreacher(id: String?) {
        if (preacher.value == id) return
        preacher.value = id
        series.value = null
    }

    /** [id] null is "All series". */
    fun pickSeries(id: String?) {
        series.value = id
    }

    /** Pull to refresh and Try again: page one again, ignoring the TTL. */
    fun refresh() {
        val q = current
        manualJob?.cancel()
        manualJob = viewModelScope.launch {
            pulling.value = true
            try {
                loadFirstPage(q, force = true)
            } finally {
                pulling.value = false
            }
        }
    }

    /** The list is near its end: load the next page unless one is on its way or everything is loaded. */
    fun loadMore() {
        if (moreJob?.isActive == true || refresh.value == SermonsRefresh.Loading) return
        val q = current
        moreJob = viewModelScope.launch {
            if (!sermons.observePaging(q).first().hasMore) return@launch
            loadingMore.value = true
            try {
                val result = sermons.loadMore(q)
                if (result !is RefreshResult.Ok) refresh.value = result.toRefresh()
            } finally {
                loadingMore.value = false
            }
        }
    }

    companion object {
        const val SEARCH_DEBOUNCE_MS = 250L
    }
}
