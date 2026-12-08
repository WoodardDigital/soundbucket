package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.SyncStateDao
import com.woodarddigital.soundbucket.core.model.EpisodeSegment
import com.woodarddigital.soundbucket.core.model.SegmentFlagBody
import com.woodarddigital.soundbucket.core.model.SegmentFlagResponse
import com.woodarddigital.soundbucket.core.model.SkipPrefsResponse
import com.woodarddigital.soundbucket.core.model.skipPrefsBody
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.SkipApi
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable

/**
 * One episode's skip segments as stored on the phone. A range belongs to one file ([fileId]), so a downloaded copy only
 * uses them when it is the copy the ranges were computed on ([downloadedFileId], recorded when the download landed).
 */
@Serializable
data class CachedSegments(
    val etag: String? = null,
    val fileId: String? = null,
    val durationMs: Long? = null,
    val segments: List<EpisodeSegment> = emptyList(),
    /** The [fileId] current when the downloaded copy was fetched; null when nothing is downloaded or it predates skipping. */
    val downloadedFileId: String? = null,
) {
    /**
     * What may be applied now. Streaming plays the copy the server holds (the one [fileId] names). A downloaded file is the
     * copy it was when it landed, so the ranges apply only while they are still that copy's.
     */
    fun usable(playingDownloaded: Boolean, streamFileId: String? = null): List<EpisodeSegment> = when {
        fileId == null -> emptyList()
        // The server named the file being streamed and it is not the one the ranges are for.
        !playingDownloaded && streamFileId != null && streamFileId != fileId -> emptyList()
        playingDownloaded && downloadedFileId != fileId -> emptyList()
        else -> segments
    }
}

/**
 * Skip segments, the member's skip modes and flags (YOUTUBE-ADSKIP-SPEC 6 to 8). Reads are cached in Room (`sync_state`,
 * wiped with the rest on sign-out) so a downloaded episode keeps skipping offline; writes need the server.
 */
interface SkipRepository {
    fun observeSegments(episodeId: String): Flow<CachedSegments?>
    suspend fun cachedSegments(episodeId: String): CachedSegments?

    /** Conditional GET (If-None-Match with the stored ETag). A 304 keeps the stored copy. */
    suspend fun refreshSegments(episodeId: String): RefreshResult

    /** After a download landed: refreshes the segments and remembers which file they were fetched for. */
    suspend fun recordDownload(episodeId: String): RefreshResult

    /** Changes whenever the member's modes change, so what is playing can fetch its segments again. */
    fun observePrefs(): Flow<SkipPrefsResponse?>
    suspend fun refreshPrefs(): RefreshResult

    /** [changes]: a mode sets that category, null clears it. */
    suspend fun setDefault(changes: Map<String, String?>): Online<SkipPrefsResponse>
    suspend fun setShow(showId: String, changes: Map<String, String?>): Online<SkipPrefsResponse>
    suspend fun clearShow(showId: String): Online<SkipPrefsResponse>

    /** [kind] is `off` or `report`. The segment disappears from the stored copy at once. */
    suspend fun flag(episodeId: String, segmentId: String, kind: String, reason: String? = null): Online<SegmentFlagResponse>
    suspend fun unflagOff(episodeId: String, segmentId: String): Online<SegmentFlagResponse>
}

@Singleton
class RoomSkipRepository @Inject internal constructor(
    private val api: SkipApi,
    private val state: SyncStateDao,
) : SkipRepository {
    private val lock = Mutex()

    override fun observeSegments(episodeId: String): Flow<CachedSegments?> =
        state.observe(segmentsKey(episodeId)).map { decode(it) }

    override suspend fun cachedSegments(episodeId: String): CachedSegments? = decode(state.get(segmentsKey(episodeId)))

    private fun decode(json: String?): CachedSegments? =
        json?.let { runCatching { StoreJson.json.decodeFromString(CachedSegments.serializer(), it) }.getOrNull() }

    private suspend fun store(episodeId: String, value: CachedSegments) =
        state.set(segmentsKey(episodeId), StoreJson.json.encodeToString(CachedSegments.serializer(), value))

    override suspend fun refreshSegments(episodeId: String): RefreshResult = guarded {
        lock.withLock {
            val have = cachedSegments(episodeId)
            val res = try {
                api.segments(episodeId, have?.etag)
            } catch (e: ApiException) {
                if (e.status == 304) return@withLock RefreshResult.Ok(false)
                throw e
            }
            val body = res.body() ?: return@withLock RefreshResult.Error("bad_response", "empty answer", res.code())
            val keepDownload = have?.downloadedFileId
            store(episodeId, CachedSegments(res.headers()["ETag"], body.fileId, body.durationMs, body.segments, keepDownload))
            RefreshResult.Ok(true)
        }
    }

    override suspend fun recordDownload(episodeId: String): RefreshResult {
        val r = refreshSegments(episodeId)
        if (r is RefreshResult.Ok) {
            lock.withLock {
                val now = cachedSegments(episodeId) ?: return r
                store(episodeId, now.copy(downloadedFileId = now.fileId))
            }
        }
        return r
    }

    // --- modes -------------------------------------------------------------------------------------------------

    override fun observePrefs(): Flow<SkipPrefsResponse?> = state.observe(PREFS_KEY).map { json ->
        json?.let { runCatching { StoreJson.json.decodeFromString(SkipPrefsResponse.serializer(), it) }.getOrNull() }
    }

    private suspend fun storePrefs(p: SkipPrefsResponse) =
        state.set(PREFS_KEY, StoreJson.json.encodeToString(SkipPrefsResponse.serializer(), p))

    override suspend fun refreshPrefs(): RefreshResult = guarded {
        storePrefs(api.prefs())
        RefreshResult.Ok(true)
    }

    override suspend fun setDefault(changes: Map<String, String?>) = online {
        api.setDefault(skipPrefsBody(changes)).also { storePrefs(it) }
    }

    override suspend fun setShow(showId: String, changes: Map<String, String?>) = online {
        api.setShow(showId, skipPrefsBody(changes)).also { storePrefs(it) }
    }

    override suspend fun clearShow(showId: String) = online {
        api.clearShow(showId).also { storePrefs(it) }
    }

    // --- flags -------------------------------------------------------------------------------------------------

    override suspend fun flag(episodeId: String, segmentId: String, kind: String, reason: String?) = online {
        val r = api.flag(segmentId, SegmentFlagBody(kind, reason))
        // Hidden for this member at once, ahead of the next fetch (the stored ETag no longer fits the body).
        lock.withLock {
            cachedSegments(episodeId)?.let { c ->
                store(episodeId, c.copy(etag = null, segments = c.segments.filterNot { it.id == segmentId }))
            }
        }
        r
    }

    override suspend fun unflagOff(episodeId: String, segmentId: String) = online {
        val r = api.unflag(segmentId)
        lock.withLock { cachedSegments(episodeId)?.let { store(episodeId, it.copy(etag = null)) } }
        refreshSegments(episodeId)
        r
    }

    companion object {
        private const val PREFS_KEY = "skip:prefs"
        private fun segmentsKey(episodeId: String) = "skip:segments:$episodeId"
    }
}
