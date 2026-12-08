package com.woodarddigital.soundbucket.core.player

import com.woodarddigital.soundbucket.core.model.EpisodeStreamResponse
import com.woodarddigital.soundbucket.core.model.ItemStreamResponse
import com.woodarddigital.soundbucket.core.model.TrackStreamsRequest
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.PlaybackApi
import java.io.FileNotFoundException
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.HttpUrl

/** A playable URL for one [MediaRef]. [url] is absolute. [expiresAt] is epoch ms. */
data class ResolvedStream(val url: String, val mime: String?, val expiresAt: Long)

/**
 * `POST /api/tracks/streams` listed the track in `unavailable`. The player skips it. A FileNotFoundException so that
 * ExoPlayer's load error policy does not retry it (retries cannot help).
 */
class TrackUnavailableException(val trackId: String) : FileNotFoundException("track $trackId is unavailable")

/**
 * A YouTube episode with no copy yet (`409 youtube_not_ready`). [state] is `downloading`, `not_downloaded` or `failed`.
 * A FileNotFoundException so ExoPlayer does not retry it, and [RecoveryPolicy] shows [message] without retrying.
 */
class YoutubeNotReadyException(val state: String?, val reason: String?) : FileNotFoundException("youtube episode not ready: $state") {
    val text: String get() = when (state) {
        "downloading" -> "Downloading…"
        "failed" -> "Download failed"
        else -> "Not downloaded yet"
    }
}

/** The book file or episode is not part of the stream the server described. Not retried either. */
class StreamNotFoundException(message: String) : FileNotFoundException(message)

/**
 * Turns an [MediaRef] into a URL. Results are cached until [expiryMarginMs] before `expiresAt` (the web's 5 minutes), so
 * an open that happens near expiry gets a fresh URL and playback continues from the same position.
 *
 * - Tracks: one `POST /api/tracks/streams` for the track plus up to [lookahead] upcoming ones (the server allows 10).
 * - Books: `GET /api/items/:id/stream` once per book; every file comes back together.
 * - Episodes: `GET /api/episodes/:id/stream`. After [markFailed] the server's `fallbackUrl` (the proxy) is used.
 *
 * Relative URLs (Drive libraries' `/api/media/...` and the proxy) are made absolute against the server. The data
 * source's client adds the bearer for the server's origin only, so a presigned bucket URL never carries it.
 */
class StreamResolver(
    private val api: PlaybackApi,
    private val serverBase: suspend () -> HttpUrl?,
    private val now: () -> Long = System::currentTimeMillis,
    private val expiryMarginMs: Long = DEFAULT_MARGIN_MS,
    private val lookahead: Int = DEFAULT_LOOKAHEAD,
    private val isLocal: (MediaRef) -> Boolean = { false },
) {
    /** Ids of the tracks after the current one, in play order. The service keeps this current. */
    @Volatile
    var upcomingTrackIds: () -> List<String> = { emptyList() }

    /** Called (on a loader thread) with the ids the server called unavailable, so the queue can drop them early. */
    @Volatile
    var onUnavailable: (List<String>) -> Unit = {}

    private val tracks = ConcurrentHashMap<String, ResolvedStream>()
    private val unavailable = ConcurrentHashMap.newKeySet<String>()
    private val books = ConcurrentHashMap<String, ItemStreamResponse>()
    private val episodes = ConcurrentHashMap<String, EpisodeStreamResponse>()
    private val episodesOnProxy = ConcurrentHashMap.newKeySet<String>()
    private val lock = Mutex()

    private fun fresh(expiresAt: Long) = expiresAt - now() > expiryMarginMs

    /** The file id the server named for a streamed episode, when it has been resolved and the server says. */
    fun episodeFileId(id: String): String? = episodes[id]?.fileId

    private val _episodeFileIds = MutableStateFlow<Map<String, String?>>(emptyMap())

    /** The file id of a streamed episode as it resolves (null until the stream response is in, or when the server names none). */
    fun observeEpisodeFileId(id: String): Flow<String?> = _episodeFileIds.map { it[id] }.distinctUntilChanged()

    suspend fun resolve(ref: MediaRef): ResolvedStream = when (ref) {
        is MediaRef.Track -> resolveTrack(ref.id)
        is MediaRef.BookFile -> resolveBookFile(ref)
        is MediaRef.Episode -> resolveEpisode(ref.id)
    }

    private suspend fun resolveTrack(id: String): ResolvedStream {
        tracks[id]?.takeIf { fresh(it.expiresAt) }?.let { return it }
        if (id in unavailable) throw TrackUnavailableException(id)
        return lock.withLock {
            tracks[id]?.takeIf { fresh(it.expiresAt) }?.let { return@withLock it }
            val extra = runCatching { upcomingTrackIds() }.getOrDefault(emptyList())
                .asSequence()
                .filter { it != id && it !in unavailable && tracks[it]?.let { s -> fresh(s.expiresAt) } != true }
                .filter { !isLocal(MediaRef.Track(it)) }
                .distinct()
                .take(lookahead)
                .toList()
            val ids = listOf(id) + extra
            val res = api.trackStreams(TrackStreamsRequest(ids.take(MAX_BATCH)))
            val base = serverBase()
            res.unavailable.forEach { unavailable += it }
            if (res.unavailable.isNotEmpty()) runCatching { onUnavailable(res.unavailable) }
            res.tracks.forEach { tracks[it.trackId] = ResolvedStream(absolute(it.url, base), it.mime.ifEmpty { null }, res.expiresAt) }
            tracks[id] ?: throw TrackUnavailableException(id)
        }
    }

    private suspend fun resolveBookFile(ref: MediaRef.BookFile): ResolvedStream {
        val stream = books[ref.itemId]?.takeIf { fresh(it.expiresAt) } ?: lock.withLock {
            books[ref.itemId]?.takeIf { fresh(it.expiresAt) } ?: api.itemStream(ref.itemId).also { books[ref.itemId] = it }
        }
        val file = stream.files.firstOrNull { it.fileId == ref.fileId }
            ?: throw StreamNotFoundException("file ${ref.fileId} is not in the stream of ${ref.itemId}")
        return ResolvedStream(absolute(file.url, serverBase()), file.mime.ifEmpty { null }, stream.expiresAt)
    }

    private suspend fun fetchEpisode(id: String): EpisodeStreamResponse = try {
        api.episodeStream(id)
    } catch (e: ApiException) {
        if (e.status == 409 && e.code == "youtube_not_ready") throw YoutubeNotReadyException(e.state, e.reason) else throw e
    }

    private suspend fun resolveEpisode(id: String): ResolvedStream {
        val stream = episodes[id]?.takeIf { fresh(it.expiresAt) } ?: lock.withLock {
            episodes[id]?.takeIf { fresh(it.expiresAt) } ?: fetchEpisode(id).also { episodes[id] = it; _episodeFileIds.update { m -> m + (id to it.fileId) } }
        }
        val useProxy = id in episodesOnProxy && stream.fallbackUrl.isNotEmpty()
        val url = if (useProxy) stream.fallbackUrl else stream.url
        return ResolvedStream(absolute(url, serverBase()), stream.mime.ifEmpty { null }, stream.expiresAt)
    }

    /**
     * Forget what is known about [ref] so the next open asks the server again. For an episode, [useFallback] also
     * switches it to the proxy `fallbackUrl` for the rest of the session (the web's one-time proxy fallback).
     */
    fun invalidate(ref: MediaRef, useFallback: Boolean = false) {
        when (ref) {
            is MediaRef.Track -> tracks.remove(ref.id)
            is MediaRef.BookFile -> books.remove(ref.itemId)
            is MediaRef.Episode -> {
                episodes.remove(ref.id)
                if (useFallback) episodesOnProxy += ref.id
            }
        }
    }

    /** True when [ref] is an episode whose publisher or presigned URL could still be swapped for the proxy. */
    fun canFallBack(ref: MediaRef): Boolean = ref is MediaRef.Episode && ref.id !in episodesOnProxy

    /** Drops every cached URL (sign-out, server change). */
    fun clear() {
        tracks.clear()
        unavailable.clear()
        books.clear()
        episodes.clear()
        _episodeFileIds.value = emptyMap()
        episodesOnProxy.clear()
    }

    /** True when [id] was reported unavailable. */
    fun isUnavailable(id: String): Boolean = id in unavailable

    companion object {
        const val DEFAULT_MARGIN_MS = 5 * 60_000L
        const val DEFAULT_LOOKAHEAD = 2
        const val MAX_BATCH = 10

        /** `/api/...` against the server's base (which may have a path prefix); absolute URLs are left alone. */
        fun absolute(url: String, base: HttpUrl?): String {
            if (!url.startsWith("/") || base == null) return url
            val prefix = base.encodedPath.trimEnd('/')
            return base.newBuilder().encodedPath("/").build().toString().trimEnd('/') + prefix + url
        }
    }
}
