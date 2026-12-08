package com.woodarddigital.soundbucket.podcasts

import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.woodarddigital.soundbucket.core.data.PodcastsRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.model.EpisodeDetail
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.PodcastDetail
import dagger.hilt.android.lifecycle.HiltViewModel
import javax.inject.Inject
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** What the episode sheet shows: the episode now, and its description once `GET /api/episodes/:id` has answered. */
data class EpisodeSheetUi(
    val episode: EpisodeSummary,
    val description: String?,
    val phase: Phase,
    /** The episode's copy state (`none`, `queued`, `running`, `done`, `failed`), once the detail is in. */
    val preserveState: String? = null,
    /** "Downloading…", "Not downloaded yet" or "Download failed" for a YouTube episode with no copy yet; else null. */
    val notReady: String? = null,
) {
    enum class Phase { Loading, Loaded, Failed }
}

sealed interface DetailBanner {
    data object Offline : DetailBanner
    data class Failed(val message: String) : DetailBanner
}

/** The state of a show's first page of episodes. */
enum class EpisodesPhase { Loading, Loaded, Offline, Failed }

sealed interface PodcastDetailUiState {
    /** Nothing cached and the first load is running. */
    data object Loading : PodcastDetailUiState

    /** 404: the show is gone or not visible to this account. */
    data class NotAvailable(val message: String) : PodcastDetailUiState

    /** Nothing cached and the load failed. */
    data class Error(val message: String) : PodcastDetailUiState

    /** Nothing cached and the phone is offline. */
    data object OfflineUncached : PodcastDetailUiState

    data class Ready(
        val show: PodcastDetail,
        val episodes: List<EpisodeSummary>,
        val newestFirst: Boolean = true,
        val episodesPhase: EpisodesPhase = EpisodesPhase.Loaded,
        val hasMore: Boolean = false,
        val loadingMore: Boolean = false,
        val refreshing: Boolean = false,
        val banner: DetailBanner? = null,
        val sheet: EpisodeSheetUi? = null,
        /** What the server lets this account do with storage; null until the podcasts list has been read. */
        val capabilities: com.woodarddigital.soundbucket.core.model.PodcastCapabilities? = null,
    ) : PodcastDetailUiState
}

internal sealed interface DetailLoad {
    data object Loading : DetailLoad
    data object Ok : DetailLoad
    data object Offline : DetailLoad
    data object NotFound : DetailLoad
    data object Failed : DetailLoad
}

private data class DetailData(
    val show: PodcastDetail?,
    val episodes: List<EpisodeSummary>,
    val hasMore: Boolean,
    val loaded: Int,
    val sheet: EpisodeSheetUi?,
    /** Episodes of this show with a complete download: what the list shows while offline. */
    val downloaded: List<EpisodeSummary> = emptyList(),
    val capabilities: com.woodarddigital.soundbucket.core.model.PodcastCapabilities? = null,
)

private data class DetailProgress(
    val newest: Boolean,
    val load: DetailLoad,
    val episodes: EpisodesPhase,
    val refreshing: Boolean,
    val loadingMore: Boolean,
)

/**
 * A show's page: its detail, a sortable (newest/oldest) list of episodes, 30 per page, and the episode sheet. All of it
 * is read from Room through [PodcastsRepository]; offline, a show seen before still opens. Subscribing, pinning and the
 * show's management menu write through the library writer (see `PodcastDetailScreen`).
 */
@OptIn(ExperimentalCoroutinesApi::class)
@HiltViewModel
class PodcastDetailViewModel @Inject constructor(
    savedState: SavedStateHandle,
    private val podcasts: PodcastsRepository,
) : ViewModel() {
    val podcastId: String = checkNotNull(savedState.get<String>("id")) { "PodcastDetail needs an id" }

    private val newest = MutableStateFlow(true)
    private val load = MutableStateFlow<DetailLoad>(DetailLoad.Loading)
    private val episodesPhase = MutableStateFlow(EpisodesPhase.Loading)
    private val refreshing = MutableStateFlow(false)
    private val loadingMore = MutableStateFlow(false)
    private val sheetEpisode = MutableStateFlow<EpisodeSummary?>(null)
    private val sheetPhase = MutableStateFlow(EpisodeSheetUi.Phase.Loading)

    private var loadJob: Job? = null
    private var episodesJob: Job? = null
    private var moreJob: Job? = null
    private var sheetJob: Job? = null

    private val sheet: Flow<EpisodeSheetUi?> = sheetEpisode.flatMapLatest { ep ->
        if (ep == null) {
            flowOf(null)
        } else {
            combine(podcasts.observeEpisode(ep.id), sheetPhase) { detail: EpisodeDetail?, phase ->
                EpisodeSheetUi(detail?.toSummary() ?: ep, detail?.description, phase, detail?.preserveState)
            }
        }
    }

    private val core = combine(
        podcasts.observePodcast(podcastId),
        newest.flatMapLatest { podcasts.observeEpisodes(podcastId, it) },
        newest.flatMapLatest { podcasts.observeEpisodesPaging(podcastId, it) },
        sheet,
        podcasts.observeDownloadedEpisodes(),
    ) { show, episodes, paging, sheet, downloaded ->
        DetailData(show, episodes, paging.hasMore, paging.loaded, sheet, downloaded.filter { it.podcastId == podcastId })
    }

    private val data = combine(core, podcasts.observePodcasts()) { d, list -> d.copy(capabilities = list.capabilities) }

    private val progress = combine(newest, load, episodesPhase, refreshing, loadingMore, ::DetailProgress)

    val state: StateFlow<PodcastDetailUiState> = combine(data, progress) { d, p -> build(d, p) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), PodcastDetailUiState.Loading)

    private fun build(d: DetailData, p: DetailProgress): PodcastDetailUiState {
        if (p.load == DetailLoad.NotFound) return PodcastDetailUiState.NotAvailable(NOT_AVAILABLE)
        val show = d.show
        if (show == null) {
            return when (p.load) {
                DetailLoad.Offline -> PodcastDetailUiState.OfflineUncached
                DetailLoad.Failed -> PodcastDetailUiState.Error(LOAD_ERROR)
                else -> PodcastDetailUiState.Loading
            }
        }
        val banner = when {
            p.load == DetailLoad.Offline || p.episodes == EpisodesPhase.Offline -> DetailBanner.Offline
            p.load == DetailLoad.Failed -> DetailBanner.Failed(LOAD_ERROR)
            p.episodes == EpisodesPhase.Failed -> DetailBanner.Failed(EPISODES_ERROR)
            else -> null
        }
        return PodcastDetailUiState.Ready(
            show = show,
            // Room holds episodes loaded under either order; only the first `loaded` of this order are the loaded pages.
            episodes = if (p.episodes == EpisodesPhase.Offline) {
                // Offline: only the downloaded episodes of this show can play, so only they are listed.
                if (p.newest) d.downloaded else d.downloaded.reversed()
            } else if (d.loaded > 0) d.episodes.take(d.loaded) else d.episodes,
            newestFirst = p.newest,
            episodesPhase = p.episodes,
            hasMore = d.hasMore,
            loadingMore = p.loadingMore,
            refreshing = p.refreshing,
            banner = banner,
            sheet = d.sheet?.let { s -> if (show.youtube != null) s.copy(notReady = youtubeCopyNote(s)) else s },
            capabilities = d.capabilities,
        )
    }

    /** The screen opened: read the show and its first page of episodes (TTL-aware). */
    fun onShown() = refresh(force = false)

    fun onPullRefresh() = refresh(force = true, showRefreshing = true)

    fun retry() {
        load.value = DetailLoad.Loading
        refresh(force = true)
    }

    private fun refresh(force: Boolean, showRefreshing: Boolean = false) {
        loadJob?.cancel()
        loadJob = viewModelScope.launch {
            if (showRefreshing) refreshing.value = true
            val sortNewest = newest.value
            try {
                val (detail, eps) = coroutineScope {
                    val a = async { podcasts.refreshPodcast(podcastId, force) }
                    val b = async { podcasts.refreshEpisodes(podcastId, sortNewest, force) }
                    a.await() to b.await()
                }
                load.value = detail.toDetailLoad()
                if (sortNewest == newest.value) episodesPhase.value = eps.toPhase()
                // What the account may do with storage (TTL-aware); a failure only leaves the options as they were.
                podcasts.refreshPodcasts(force = false)
            } finally {
                refreshing.value = false
            }
        }
    }

    /** Switches between Newest and Oldest: the repository re-queries the server for that order (once per TTL). */
    fun setSort(newestFirst: Boolean) {
        if (newest.value == newestFirst) return
        newest.value = newestFirst
        episodesPhase.value = EpisodesPhase.Loading
        episodesJob?.cancel()
        moreJob?.cancel()
        loadingMore.value = false
        episodesJob = viewModelScope.launch {
            val r = podcasts.refreshEpisodes(podcastId, newestFirst, force = false)
            if (newest.value == newestFirst) episodesPhase.value = r.toPhase()
        }
    }

    /** The next page of episodes, when there is one and none is loading. */
    fun loadMore() {
        if (moreJob?.isActive == true) return
        val sortNewest = newest.value
        moreJob = viewModelScope.launch {
            if (!podcasts.observeEpisodesPaging(podcastId, sortNewest).first().hasMore) return@launch
            loadingMore.value = true
            try {
                val r = podcasts.loadMoreEpisodes(podcastId, sortNewest)
                if (r !is RefreshResult.Ok && sortNewest == newest.value) episodesPhase.value = r.toPhase()
            } finally {
                loadingMore.value = false
            }
        }
    }

    /** Opens the sheet of [episode] and reads its description. */
    fun openEpisode(episode: EpisodeSummary) {
        sheetJob?.cancel()
        sheetPhase.value = EpisodeSheetUi.Phase.Loading
        sheetEpisode.value = episode
        sheetJob = viewModelScope.launch {
            sheetPhase.value = when (podcasts.refreshEpisode(episode.id, force = false)) {
                is RefreshResult.Ok -> EpisodeSheetUi.Phase.Loaded
                else -> EpisodeSheetUi.Phase.Failed
            }
        }
    }

    fun closeEpisode() {
        sheetJob?.cancel()
        sheetEpisode.value = null
    }

    private fun RefreshResult.toDetailLoad(): DetailLoad = when (this) {
        is RefreshResult.Ok -> DetailLoad.Ok
        RefreshResult.Offline -> DetailLoad.Offline
        is RefreshResult.Error -> if (status == 404) DetailLoad.NotFound else DetailLoad.Failed
    }

    private fun RefreshResult.toPhase(): EpisodesPhase = when (this) {
        is RefreshResult.Ok -> EpisodesPhase.Loaded
        RefreshResult.Offline -> EpisodesPhase.Offline
        is RefreshResult.Error -> EpisodesPhase.Failed
    }

    companion object {
        const val NOT_AVAILABLE = "This podcast isn't available."
        const val LOAD_ERROR = "Couldn't load this podcast."
        const val EPISODES_ERROR = "Couldn't load the episodes."
    }
}

/** The line for a YouTube episode that cannot play yet; null once it has a copy (or before the detail says). */
internal fun youtubeCopyNote(s: EpisodeSheetUi): String? {
    val state = s.preserveState ?: return null
    if (s.episode.preserved || state == "done") return null
    return youtubeNotReadyText(when (state) { "failed" -> "failed"; "none" -> "not_downloaded"; else -> "downloading" })
}
