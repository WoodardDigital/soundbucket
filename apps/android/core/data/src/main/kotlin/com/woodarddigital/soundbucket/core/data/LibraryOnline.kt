package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.AlbumDao
import com.woodarddigital.soundbucket.core.database.dao.PlaylistDao
import com.woodarddigital.soundbucket.core.database.dao.PodcastDao
import com.woodarddigital.soundbucket.core.model.AlbumSummary
import com.woodarddigital.soundbucket.core.model.ClearPreservedRequest
import com.woodarddigital.soundbucket.core.model.DiscoverResult
import com.woodarddigital.soundbucket.core.model.PlaylistDetail
import com.woodarddigital.soundbucket.core.model.PodcastCreateRequest
import com.woodarddigital.soundbucket.core.model.PodcastDetail
import com.woodarddigital.soundbucket.core.model.PodcastPatchRequest
import com.woodarddigital.soundbucket.core.model.SmartPreviewRequest
import com.woodarddigital.soundbucket.core.model.SmartPreviewResponse
import com.woodarddigital.soundbucket.core.model.SmartRules
import com.woodarddigital.soundbucket.core.model.YoutubeCreated
import com.woodarddigital.soundbucket.core.model.YoutubePodcastCreateRequest
import com.woodarddigital.soundbucket.core.model.YoutubeResolveRequest
import com.woodarddigital.soundbucket.core.model.YoutubeResolved
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.MusicApi
import com.woodarddigital.soundbucket.core.network.PodcastsApi
import com.woodarddigital.soundbucket.core.network.YoutubeApi
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.SerializationException

/** The answer to a call that needs the server right now (it has no offline form). */
sealed interface Online<out T> {
    data class Ok<T>(val value: T) : Online<T>

    /** The server could not be reached. */
    data object Offline : Online<Nothing>

    /** The server said no. [podcastId] names the existing show for `already_subscribed`. */
    data class Failed(
        val status: Int,
        val code: String,
        val message: String,
        val retryAfterSec: Int? = null,
        val podcastId: String? = null,
    ) : Online<Nothing>
}

internal suspend fun <T> online(block: suspend () -> T): Online<T> = try {
    Online.Ok(block())
} catch (e: CancellationException) {
    throw e
} catch (e: ApiException) {
    if (e.isNetwork) Online.Offline else Online.Failed(e.status, e.code, e.message ?: e.code, e.retryAfterSec, e.podcastId)
} catch (e: SerializationException) {
    Online.Failed(0, "bad_response", e.message ?: "unreadable response")
} catch (e: IllegalArgumentException) {
    Online.Failed(0, "bad_response", e.message ?: "unreadable response")
}

/**
 * The calls that cannot be queued: they need the server's answer (a live preview, saving a smart playlist as a normal
 * one, adding a feed, changing how a show keeps episodes). The result is stored in Room when it succeeds.
 */
interface LibraryOnline {
    suspend fun previewSmart(rules: SmartRules): Online<SmartPreviewResponse>
    suspend fun freezePlaylist(id: String): Online<PlaylistDetail>
    suspend fun reshufflePlaylist(id: String): Online<PlaylistDetail>

    /** Albums whose title matches [query], for the cover picker (only those with art are worth showing). */
    suspend fun searchAlbums(query: String): Online<List<AlbumSummary>>

    suspend fun discoverPodcasts(query: String): Online<List<DiscoverResult>>
    suspend fun createPodcast(request: PodcastCreateRequest): Online<PodcastDetail>
    suspend fun patchPodcast(id: String, request: PodcastPatchRequest): Online<PodcastDetail>
    suspend fun deletePodcast(id: String, deletePreserved: Boolean): Online<Unit>

    /** Queues one poll of the feed on the server. */
    suspend fun refreshPodcast(id: String): Online<Unit>

    /** Marks the stored copies expired; returns how many. */
    suspend fun clearPreserved(id: String, includePinned: Boolean): Online<Int>

    /** `GET /api/youtube/config`: whether the server has YouTube sources on (so the add flow shows the option). */
    suspend fun youtubeEnabled(): Online<Boolean>

    /** Parses a channel or playlist link or `@handle` on the server. Nothing is downloaded. */
    suspend fun resolveYoutube(input: String, libraryId: String? = null): Online<YoutubeResolved>

    /** `POST /api/podcasts` with a YouTube `source`. 409 `youtube_disabled`, `youtube_channel_limit`, `already_subscribed`. */
    suspend fun createYoutubePodcast(request: YoutubePodcastCreateRequest): Online<YoutubeCreated>
}

@Singleton
class NetworkLibraryOnline @Inject internal constructor(
    private val music: MusicApi,
    private val podcastsApi: PodcastsApi,
    private val youtubeApi: YoutubeApi,
    private val playlists: PlaylistDao,
    private val albums: AlbumDao,
    private val podcasts: PodcastDao,
    private val me: MeRepository,
    private val time: TimeProvider,
) : LibraryOnline {
    override suspend fun previewSmart(rules: SmartRules) = online { music.previewSmart(SmartPreviewRequest(rules)) }

    override suspend fun freezePlaylist(id: String) = online {
        val d = music.freezePlaylist(id)
        playlists.replaceDetail(d.toEntity(time.now()), d.tracks.map { it.id })
        d
    }

    override suspend fun reshufflePlaylist(id: String) = online {
        val d = music.reshufflePlaylist(id)
        playlists.replaceDetail(d.toEntity(time.now()), d.tracks.map { it.id })
        d
    }

    override suspend fun searchAlbums(query: String) = online {
        val found = music.albums(q = query, limit = 24, sort = "title").albums
        if (found.isNotEmpty()) albums.upsertSummaries(found.map { it.toRow() })
        found
    }

    /** A podcast call that answers 503 `podcasts_disabled` also switches the feature off in the cached account. */
    private suspend fun <T> podcastCall(block: suspend () -> T): Online<T> {
        val r = online(block)
        if (r is Online.Failed && r.status == 503 && r.code == "podcasts_disabled") me.setPodcastsDisabled(true)
        return r
    }

    override suspend fun discoverPodcasts(query: String) = podcastCall { podcastsApi.discover(query, limit = 15).results }

    override suspend fun createPodcast(request: PodcastCreateRequest) = podcastCall {
        val d = podcastsApi.createPodcast(request)
        podcasts.upsertPodcast(d.toEntity(time.now()))
        me.setPodcastsDisabled(false)
        d
    }

    override suspend fun patchPodcast(id: String, request: PodcastPatchRequest) = podcastCall {
        val d = podcastsApi.patchPodcast(id, request)
        podcasts.upsertPodcast(d.toEntity(time.now()))
        d
    }

    override suspend fun deletePodcast(id: String, deletePreserved: Boolean) = podcastCall {
        podcastsApi.deletePodcast(id, if (deletePreserved) 1 else null)
        podcasts.deleteEpisodesOf(id)
        podcasts.deletePodcast(id)
    }

    override suspend fun refreshPodcast(id: String) = podcastCall { podcastsApi.refreshPodcast(id); Unit }

    override suspend fun clearPreserved(id: String, includePinned: Boolean) =
        podcastCall { podcastsApi.clearPreserved(id, ClearPreservedRequest(includePinned)).expired }

    override suspend fun youtubeEnabled() = podcastCall { youtubeApi.config().enabled }

    override suspend fun resolveYoutube(input: String, libraryId: String?) = podcastCall { youtubeApi.resolve(YoutubeResolveRequest(input.trim()), libraryId) }

    override suspend fun createYoutubePodcast(request: YoutubePodcastCreateRequest) = podcastCall {
        val d = youtubeApi.createShow(request)
        me.setPodcastsDisabled(false)
        d
    }
}
