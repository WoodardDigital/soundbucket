package com.woodarddigital.soundbucket.podcasts

import com.woodarddigital.soundbucket.core.data.MeRepository
import com.woodarddigital.soundbucket.core.data.MeSnapshot
import com.woodarddigital.soundbucket.core.data.MeUser
import com.woodarddigital.soundbucket.core.data.PageInfo
import com.woodarddigital.soundbucket.core.data.PodcastList
import com.woodarddigital.soundbucket.core.data.PodcastsRepository
import com.woodarddigital.soundbucket.core.data.RefreshResult
import com.woodarddigital.soundbucket.core.model.EpisodeDetail
import com.woodarddigital.soundbucket.core.model.EpisodeProgress
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.MeLibrary
import com.woodarddigital.soundbucket.core.model.PodcastDetail
import com.woodarddigital.soundbucket.core.model.PodcastSummary
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.map

/** A fixed "now" for relative dates in tests: 2026-11-22 12:00 UTC. */
const val NOW = 1_795_348_800_000L
const val HOUR = 3_600_000L
const val DAY = 24 * HOUR

fun show(
    id: String,
    title: String = "Show $id",
    followed: Boolean = true,
    unplayed: Int = 0,
    cover: String? = "h-$id",
    feedStatus: String = "ok",
    author: String? = null,
) = PodcastSummary(
    id = id, libraryId = "lib-p", title = title, author = author, coverHash = cover, followed = followed,
    unplayedCount = unplayed, feedStatus = feedStatus, latestEpisodeAt = NOW - DAY,
)

fun episode(
    id: String,
    title: String = "Episode $id",
    podcastId: String = "p1",
    podcastTitle: String = "Show $podcastId",
    pubDate: Long = NOW,
    durationMs: Long? = 46 * 60_000L,
    progress: EpisodeProgress? = null,
    video: Boolean = false,
    preserved: Boolean = false,
) = EpisodeSummary(
    id = id, podcastId = podcastId, podcastTitle = podcastTitle, libraryId = "lib-p", title = title, pubDate = pubDate,
    durationMs = durationMs, progress = progress, mediaKind = if (video) "video" else "audio", preserved = preserved,
)

fun detail(
    id: String = "p1",
    title: String = "Field Notes",
    followed: Boolean = true,
    manage: Boolean = false,
    description: String? = "Stories from people who work at the edge of things.",
    storageMode: String = "stream",
    lastPolledAt: Long? = NOW - 3 * HOUR,
    failures: Int? = null,
    lastError: String? = null,
    storageFull: Int? = null,
) = PodcastDetail(
    id = id, libraryId = "lib-p", title = title, author = "Ada", coverHash = "h-$id", followed = followed,
    description = description, storageMode = storageMode, canManage = manage, lastPolledAt = lastPolledAt,
    consecutiveFailures = failures, lastError = lastError, storageFullCount = storageFull, episodeCount = 24,
)

fun podcastLibrary(id: String = "lib-p") = MeLibrary(id, "Podcasts", "podcast", "listener")
fun musicLibrary(id: String = "lib-m") = MeLibrary(id, "Music", "music", "listener")
fun bookLibrary(id: String = "lib-b") = MeLibrary(id, "Books", "book", "listener")

fun snapshot(
    admin: Boolean = false,
    libraries: List<MeLibrary> = listOf(podcastLibrary()),
    podcastsDisabled: Boolean = false,
    requests: Boolean = false,
) = MeSnapshot(
    user = MeUser("u1", "alice", "Alice", admin, totpEnabled = false, mfaSetupRequired = false),
    libraries = libraries,
    podcastsDisabled = podcastsDisabled,
    requestsAvailable = requests,
)

class FakeMe(initial: MeSnapshot = snapshot()) : MeRepository {
    val flow = MutableStateFlow(initial)
    var refreshes = 0
    override val snapshot: Flow<MeSnapshot> = flow
    override suspend fun current(): MeSnapshot = flow.value
    override suspend fun refresh(force: Boolean): RefreshResult {
        refreshes++
        return RefreshResult.Ok()
    }
    override suspend fun setPodcastsDisabled(disabled: Boolean) {
        flow.value = flow.value.copy(podcastsDisabled = disabled)
    }
}

/** An in-memory [PodcastsRepository]. Set the results to script failures; [calls] records every refresh. */
class FakePodcastsRepository : PodcastsRepository {
    val list = MutableStateFlow(PodcastList(emptyList(), emptyList(), null))
    val latest = MutableStateFlow<List<EpisodeSummary>>(emptyList())
    val latestPaging = MutableStateFlow(PageInfo(null, 0))
    val details = MutableStateFlow<PodcastDetail?>(null)
    val newestEpisodes = MutableStateFlow<List<EpisodeSummary>>(emptyList())
    val oldestEpisodes = MutableStateFlow<List<EpisodeSummary>>(emptyList())
    val newestPaging = MutableStateFlow(PageInfo(null, 0))
    val oldestPaging = MutableStateFlow(PageInfo(null, 0))
    val episodeDetails = MutableStateFlow<Map<String, EpisodeDetail>>(emptyMap())
    val downloadedEpisodes = MutableStateFlow<List<EpisodeSummary>>(emptyList())

    var podcastsResult: RefreshResult = RefreshResult.Ok()
    var latestResult: RefreshResult = RefreshResult.Ok()
    var podcastResult: RefreshResult = RefreshResult.Ok()
    var episodesResult: RefreshResult = RefreshResult.Ok()
    var episodeResult: RefreshResult = RefreshResult.Ok()

    /** Run on every `refreshPodcasts`, to simulate the server changing the list (a cover arriving, say). */
    var onRefreshPodcasts: (Int) -> Unit = {}

    /** Gate that holds `refreshPodcasts` until completed, to look at the loading state. */
    var podcastsGate: kotlinx.coroutines.CompletableDeferred<Unit>? = null

    val calls = mutableListOf<String>()
    var podcastsRefreshes = 0

    fun callsOf(prefix: String) = calls.filter { it.startsWith(prefix) }

    override fun observePodcasts(): Flow<PodcastList> = list

    override fun observeDownloadedEpisodes(): Flow<List<EpisodeSummary>> = downloadedEpisodes

    override suspend fun refreshPodcasts(force: Boolean): RefreshResult {
        calls += "refreshPodcasts(force=$force)"
        podcastsRefreshes++
        podcastsGate?.await()
        onRefreshPodcasts(podcastsRefreshes)
        return podcastsResult
    }

    override fun observePodcast(id: String): Flow<PodcastDetail?> = details

    override suspend fun refreshPodcast(id: String, force: Boolean): RefreshResult {
        calls += "refreshPodcast($id,force=$force)"
        return podcastResult
    }

    override fun observeEpisodes(podcastId: String, newestFirst: Boolean): Flow<List<EpisodeSummary>> =
        if (newestFirst) newestEpisodes else oldestEpisodes

    override fun observeEpisodesPaging(podcastId: String, newestFirst: Boolean): Flow<PageInfo> =
        if (newestFirst) newestPaging else oldestPaging

    override suspend fun refreshEpisodes(podcastId: String, newestFirst: Boolean, force: Boolean): RefreshResult {
        calls += "refreshEpisodes($podcastId,newest=$newestFirst,force=$force)"
        return episodesResult
    }

    override suspend fun loadMoreEpisodes(podcastId: String, newestFirst: Boolean): RefreshResult {
        calls += "loadMoreEpisodes($podcastId,newest=$newestFirst)"
        return episodesResult
    }

    override fun observeLatestEpisodes(): Flow<List<EpisodeSummary>> = latest
    override fun observeLatestPaging(): Flow<PageInfo> = latestPaging

    override suspend fun refreshLatest(force: Boolean): RefreshResult {
        calls += "refreshLatest(force=$force)"
        return latestResult
    }

    override suspend fun loadMoreLatest(): RefreshResult {
        calls += "loadMoreLatest"
        return latestResult
    }

    override fun observeEpisode(id: String): Flow<EpisodeDetail?> = episodeDetails.map { it[id] }

    override suspend fun refreshEpisode(id: String, force: Boolean): RefreshResult {
        calls += "refreshEpisode($id,force=$force)"
        return episodeResult
    }
}

