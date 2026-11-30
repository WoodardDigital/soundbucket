package com.woodarddigital.soundbucket.podcasts

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.PodcastList
import com.woodarddigital.soundbucket.core.data.PodcastsRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ErrorCodes
import com.woodarddigital.soundbucket.core.model.PodcastSummary
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** A notice above the lists while cached data stays on screen. */
sealed interface PodcastsBanner {
    data object Offline : PodcastsBanner
    data class Failed(val message: String) : PodcastsBanner
}

sealed interface PodcastsUiState {
    /** Nothing cached yet and the first load is running. */
    data object Loading : PodcastsUiState

    /** No podcast library, or the server has podcasts switched off. */
    data class Unavailable(val isAdmin: Boolean, val hasLibrary: Boolean) : PodcastsUiState

    /** Nothing cached and the load failed. */
    data class Error(val message: String) : PodcastsUiState

    data class Ready(
        val followed: List<PodcastSummary>,
        val others: List<PodcastSummary>,
        val latest: List<EpisodeSummary>,
        val hasMoreLatest: Boolean = false,
        val loadingMore: Boolean = false,
        val refreshing: Boolean = false,
        val banner: PodcastsBanner? = null,
        /** What the server lets this account do (saving episodes, discovery); null until the list has loaded. */
        val capabilities: com.woodarddigital.soundbucket.core.model.PodcastCapabilities? = null,
    ) : PodcastsUiState {
        val isEmpty: Boolean get() = followed.isEmpty() && others.isEmpty()
    }
}

/** What the last load of the list did. */
internal sealed interface ListLoad {
    data object Loading : ListLoad
    data object Ok : ListLoad
    data object Offline : ListLoad
    data class Failed(val code: String, val message: String) : ListLoad
}

private data class Cached(
    val list: PodcastList,
    val latest: List<EpisodeSummary>,
    val hasMore: Boolean,
    val loaded: Boolean,
    val isAdmin: Boolean,
    val hasLibrary: Boolean,
    val available: Boolean,
)

private data class Progress(val load: ListLoad, val refreshing: Boolean, val loadingMore: Boolean)

/**
 * The Podcasts tab: followed shows, the other shows on the server, and the latest episodes of followed shows (30 per
 * page). Everything shown comes from Room through [PodcastsRepository]; a refresh failure never hides cached data.
 *
 * Covers: while any show lacks a `coverHash` the list is re-read at 3, 6, 12 and 24 s after a user-started load (the
 * server fetches covers in the background). That is a one-shot bounded retry, not polling, and [onHidden] cancels it.
 */
@HiltViewModel
class PodcastsViewModel @Inject constructor(
    private val podcasts: PodcastsRepository,
    private val me: MeRepository,
) : ViewModel() {
    private val load = MutableStateFlow<ListLoad>(ListLoad.Loading)
    private val refreshing = MutableStateFlow(false)
    private val loadingMore = MutableStateFlow(false)

    private var loadJob: Job? = null
    private var moreJob: Job? = null
    private var coverJob: Job? = null

    private val cached = combine(
        podcasts.observePodcasts(),
        podcasts.observeLatestEpisodes(),
        podcasts.observeLatestPaging(),
        me.snapshot,
    ) { list, latest, paging, snap ->
        Cached(
            list = list,
            latest = latest,
            hasMore = paging.hasMore,
            loaded = snap.loaded,
            isAdmin = snap.user?.isAdmin == true,
            hasLibrary = snap.podcastLibraries.isNotEmpty(),
            available = snap.podcastsAvailable,
        )
    }

    private val progress = combine(load, refreshing, loadingMore, ::Progress)

    val state: StateFlow<PodcastsUiState> = combine(cached, progress) { data, p -> build(data, p) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), PodcastsUiState.Loading)

    private fun build(data: Cached, p: Progress): PodcastsUiState {
        val disabled = (p.load as? ListLoad.Failed)?.code == ErrorCodes.PODCASTS_DISABLED
        if ((data.loaded && !data.available) || disabled) return PodcastsUiState.Unavailable(data.isAdmin, data.hasLibrary)
        val hasData = data.list.followed.isNotEmpty() || data.list.others.isNotEmpty()
        if (!hasData) {
            when (p.load) {
                ListLoad.Loading -> return PodcastsUiState.Loading
                ListLoad.Offline -> return PodcastsUiState.Error(OFFLINE_NOTE)
                is ListLoad.Failed -> return PodcastsUiState.Error(LOAD_ERROR)
                ListLoad.Ok -> Unit
            }
        }
        return PodcastsUiState.Ready(
            followed = data.list.followed,
            others = data.list.others,
            latest = data.latest,
            hasMoreLatest = data.hasMore,
            loadingMore = p.loadingMore,
            refreshing = p.refreshing,
            capabilities = data.list.capabilities,
            banner = when (p.load) {
                ListLoad.Offline -> PodcastsBanner.Offline
                is ListLoad.Failed -> PodcastsBanner.Failed(LOAD_ERROR)
                ListLoad.Loading, ListLoad.Ok -> null
            },
        )
    }

    /** The screen came on show: read the account flags and both lists (TTL-aware), then start the cover retries. */
    fun onShown() {
        viewModelScope.launch { me.refresh(false) }
        refresh(force = false)
    }

    /** The screen left: stop the cover retries. */
    fun onHidden() {
        coverJob?.cancel()
        coverJob = null
    }

    /** Pull to refresh. */
    fun onPullRefresh() = refresh(force = true, showRefreshing = true)

    /** The error state's Try again. */
    fun retry() {
        load.value = ListLoad.Loading
        refresh(force = true)
    }

    private fun refresh(force: Boolean, showRefreshing: Boolean = false) {
        loadJob?.cancel()
        coverJob?.cancel()
        loadJob = viewModelScope.launch {
            if (showRefreshing) refreshing.value = true
            try {
                val (list, latest) = coroutineScope {
                    val a = async { podcasts.refreshPodcasts(force) }
                    val b = async { podcasts.refreshLatest(force) }
                    a.await() to b.await()
                }
                load.value = toLoad(list) ?: toLoad(latest) ?: ListLoad.Ok
            } finally {
                refreshing.value = false
            }
            startCoverRetries()
        }
    }

    /** The next page of "Latest episodes", when there is one and none is loading. */
    fun loadMoreLatest() {
        if (moreJob?.isActive == true) return
        moreJob = viewModelScope.launch {
            if (!podcasts.observeLatestPaging().first().hasMore) return@launch
            loadingMore.value = true
            try {
                val r = podcasts.loadMoreLatest()
                toLoad(r)?.let { load.value = it }
            } finally {
                loadingMore.value = false
            }
        }
    }

    private fun toLoad(r: RefreshResult): ListLoad? = when (r) {
        is RefreshResult.Ok -> null
        RefreshResult.Offline -> ListLoad.Offline
        is RefreshResult.Error -> ListLoad.Failed(r.code, r.message)
    }

    /**
     * Re-reads the list while a show has no cover: after 3, 6, 12 and 24 s, each only if a cover is still missing and
     * the last read reached the server. After the fourth the retries are over until the next user-started load.
     */
    private fun startCoverRetries() {
        coverJob?.cancel()
        coverJob = viewModelScope.launch {
            for (wait in COVER_RETRY_DELAYS_MS) {
                if (!anyCoverMissing()) return@launch
                delay(wait)
                if (podcasts.refreshPodcasts(force = true) !is RefreshResult.Ok) return@launch
            }
        }
    }

    private suspend fun anyCoverMissing(): Boolean {
        val l = podcasts.observePodcasts().first()
        return (l.followed + l.others).any { it.coverHash.isNullOrEmpty() }
    }

    companion object {
        const val LOAD_ERROR = "Couldn't load podcasts."
        const val OFFLINE_NOTE = "You're offline."
    }
}
