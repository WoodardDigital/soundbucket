package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.DownloadDao
import com.woodarddigital.soundbucket.core.database.dao.PodcastDao
import com.woodarddigital.soundbucket.core.database.dao.ProgressDao
import com.woodarddigital.soundbucket.core.database.dao.SyncStateDao
import com.woodarddigital.soundbucket.core.model.EpisodeDetail
import com.woodarddigital.soundbucket.core.model.EpisodeSummary
import com.woodarddigital.soundbucket.core.model.ErrorCodes
import com.woodarddigital.soundbucket.core.model.PodcastCapabilities
import com.woodarddigital.soundbucket.core.model.PodcastDetail
import com.woodarddigital.soundbucket.core.model.PodcastSummary
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.PodcastsApi
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

/**
 * The podcasts list: shows you follow, the other shows on the server, and what the server lets you do.
 * [capabilities] is null until the first load.
 */
data class PodcastList(
    val followed: List<PodcastSummary>,
    val others: List<PodcastSummary>,
    val capabilities: PodcastCapabilities?,
)

interface PodcastsRepository {
    fun observePodcasts(): Flow<PodcastList>

    /** `GET /api/podcasts?limit=200`. A 503 `podcasts_disabled` comes back as `Error` and flips the feature flag off. */
    suspend fun refreshPodcasts(force: Boolean = false): RefreshResult

    fun observePodcast(id: String): Flow<PodcastDetail?>
    suspend fun refreshPodcast(id: String, force: Boolean = false): RefreshResult

    /** A show's episodes, newest or oldest first, as many as have been loaded (30 per page). */
    fun observeEpisodes(podcastId: String, newestFirst: Boolean = true): Flow<List<EpisodeSummary>>
    fun observeEpisodesPaging(podcastId: String, newestFirst: Boolean = true): Flow<PageInfo>
    suspend fun refreshEpisodes(podcastId: String, newestFirst: Boolean = true, force: Boolean = false): RefreshResult
    suspend fun loadMoreEpisodes(podcastId: String, newestFirst: Boolean = true): RefreshResult

    /** "Latest episodes": newest episodes of followed shows (`GET /api/episodes?followed=1&sort=newest`), 30 per page. */
    fun observeLatestEpisodes(): Flow<List<EpisodeSummary>>
    fun observeLatestPaging(): Flow<PageInfo>
    suspend fun refreshLatest(force: Boolean = false): RefreshResult
    suspend fun loadMoreLatest(): RefreshResult

    fun observeEpisode(id: String): Flow<EpisodeDetail?>
    suspend fun refreshEpisode(id: String, force: Boolean = false): RefreshResult

    /** Episodes whose download is complete (every show), newest first: what offline mode lists. */
    fun observeDownloadedEpisodes(): Flow<List<EpisodeSummary>> = kotlinx.coroutines.flow.flowOf(emptyList())
}

@Singleton
class RoomPodcastsRepository @Inject internal constructor(
    private val api: PodcastsApi,
    private val podcasts: PodcastDao,
    private val progress: ProgressDao,
    private val syncState: SyncStateDao,
    private val me: MeRepository,
    private val gate: CacheGate,
    private val time: TimeProvider,
    private val downloads: DownloadDao,
) : PodcastsRepository {

    override fun observePodcasts(): Flow<PodcastList> =
        combine(podcasts.observeAll(), syncState.observe(CAPS_KEY)) { rows, capsJson ->
            val all = rows.map { it.toSummary() }
            val caps = capsJson?.let {
                runCatching { StoreJson.json.decodeFromString(PodcastCapabilities.serializer(), it) }.getOrNull()
            }
            PodcastList(
                followed = all.filter { it.followed }.sortedWith(
                    compareByDescending<PodcastSummary> { it.latestEpisodeAt ?: 0 }.thenBy { it.title.lowercase() },
                ),
                others = all.filterNot { it.followed },
                capabilities = caps,
            )
        }

    override suspend fun refreshPodcasts(force: Boolean): RefreshResult =
        gate.refresh("podcasts", Ttl.PODCASTS_MS, force) {
            tracked {
                val r = api.podcasts(limit = LIST_LIMIT)
                podcasts.upsertSummaries(r.podcasts.map { it.toRow() })
                // The whole list fits in one page: shows missing from it are gone (or no longer visible).
                if (r.total <= r.podcasts.size) {
                    val keep = r.podcasts.map { it.id }.toSet()
                    for (cached in podcasts.observeAll().first()) {
                        if (cached.id !in keep) {
                            podcasts.deleteEpisodesOf(cached.id)
                            podcasts.deletePodcast(cached.id)
                        }
                    }
                }
                syncState.set(CAPS_KEY, StoreJson.json.encodeToString(PodcastCapabilities.serializer(), r.capabilities))
                r.total
            }
        }

    override fun observeDownloadedEpisodes(): Flow<List<EpisodeSummary>> =
        downloads.observeDownloadedEpisodes().map { rows -> rows.map { it.toSummary() } }

    override fun observePodcast(id: String): Flow<PodcastDetail?> = podcasts.observeById(id).map { it?.toDetail() }

    override suspend fun refreshPodcast(id: String, force: Boolean): RefreshResult =
        gate.refresh("podcast:$id", Ttl.DETAIL_MS, force) {
            tracked {
                podcasts.upsertPodcast(api.podcast(id).toEntity(time.now()))
                null
            }
        }

    // --- episodes of one show ---

    override fun observeEpisodes(podcastId: String, newestFirst: Boolean): Flow<List<EpisodeSummary>> =
        podcasts.observeEpisodes(podcastId, newestFirst).map { rows -> rows.map { it.toSummary() } }

    override fun observeEpisodesPaging(podcastId: String, newestFirst: Boolean) =
        gate.observeInfo(episodesKey(podcastId, newestFirst))

    override suspend fun refreshEpisodes(podcastId: String, newestFirst: Boolean, force: Boolean) =
        gate.refreshFirstPage(episodesKey(podcastId, newestFirst), Ttl.LIST_MS, force, EPISODE_PAGE) { o, l ->
            episodesPage(podcastId, newestFirst, o, l)
        }

    override suspend fun loadMoreEpisodes(podcastId: String, newestFirst: Boolean) =
        gate.loadMore(episodesKey(podcastId, newestFirst), Ttl.LIST_MS, EPISODE_PAGE) { o, l ->
            episodesPage(podcastId, newestFirst, o, l)
        }

    private suspend fun episodesPage(podcastId: String, newestFirst: Boolean, offset: Int, limit: Int): PageResult =
        tracked {
            val r = api.podcastEpisodes(podcastId, sort = if (newestFirst) "newest" else "oldest", limit = limit, offset = offset)
            storeEpisodes(r.episodes)
            PageResult(r.episodes.size, r.total)
        }

    // --- latest followed ---

    override fun observeLatestEpisodes(): Flow<List<EpisodeSummary>> =
        podcasts.observeFollowedEpisodes(limit = -1).map { rows -> rows.map { it.toSummary() } }

    override fun observeLatestPaging() = gate.observeInfo(LATEST_KEY)

    override suspend fun refreshLatest(force: Boolean) =
        gate.refreshFirstPage(LATEST_KEY, Ttl.PODCASTS_MS, force, EPISODE_PAGE) { o, l -> latestPage(o, l) }

    override suspend fun loadMoreLatest() = gate.loadMore(LATEST_KEY, Ttl.PODCASTS_MS, EPISODE_PAGE) { o, l -> latestPage(o, l) }

    private suspend fun latestPage(offset: Int, limit: Int): PageResult = tracked {
        val r = api.episodes(followed = true, sort = "newest", limit = limit, offset = offset)
        storeEpisodes(r.episodes)
        PageResult(r.episodes.size, r.total)
    }

    // --- one episode ---

    override fun observeEpisode(id: String): Flow<EpisodeDetail?> = podcasts.observeEpisode(id).map { it?.toDetail() }

    override suspend fun refreshEpisode(id: String, force: Boolean): RefreshResult =
        gate.refresh("episode:$id", Ttl.DETAIL_MS, force) {
            tracked {
                val d = api.episode(id)
                podcasts.upsertEpisode(d.toEntity(time.now()))
                d.progress?.let { progress.upsertIfNewer(it.toEntity(id)) }
                null
            }
        }

    // --- helpers ---

    private suspend fun storeEpisodes(episodes: List<EpisodeSummary>) {
        if (episodes.isEmpty()) return
        podcasts.upsertEpisodeSummaries(episodes.map { it.toRow() }, episodes.preserveStates())
        val rows = episodes.mapNotNull { e -> e.progress?.toEntity(e.id) }
        if (rows.isNotEmpty()) progress.upsertAllIfNewer(rows)
    }

    /** Keeps the "podcasts are switched off on this server" flag in step with what podcast routes answer. */
    private suspend fun <T> tracked(block: suspend () -> T): T {
        val result = try {
            block()
        } catch (e: ApiException) {
            if (e.status == 503 && e.code == ErrorCodes.PODCASTS_DISABLED) me.setPodcastsDisabled(true)
            throw e
        }
        me.setPodcastsDisabled(false)
        return result
    }

    private fun episodesKey(podcastId: String, newestFirst: Boolean) =
        "podcast:$podcastId:episodes:${if (newestFirst) "newest" else "oldest"}"

    companion object {
        private const val CAPS_KEY = "podcastCapabilities"
        private const val LATEST_KEY = "episodes:latest"
        private const val LIST_LIMIT = 200
        const val EPISODE_PAGE = 30
    }
}
