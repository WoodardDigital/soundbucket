package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.CacheMetaDao
import com.woodarddigital.soundbucket.core.database.dao.SyncStateDao
import com.woodarddigital.soundbucket.core.network.ApiException
import java.util.concurrent.ConcurrentHashMap
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json

/** Wall-clock source for cache TTLs and retry timing. Injectable so tests control time. */
fun interface TimeProvider {
    fun now(): Long
}

object SystemTimeProvider : TimeProvider {
    override fun now(): Long = System.currentTimeMillis()
}

/**
 * Per-type freshness windows for `cache_meta`. A screen's `refresh(force = false)` does nothing while the cached copy is
 * younger than its TTL; pull-to-refresh passes `force = true`. Search is never cached in Room.
 */
object Ttl {
    const val ME_MS = 5 * 60_000L
    const val HOME_MS = 5 * 60_000L
    const val LIST_MS = 10 * 60_000L
    const val DETAIL_MS = 10 * 60_000L
    const val MUSIC_HOME_MS = 60_000L
    const val PLAYLISTS_MS = 5 * 60_000L
    const val GENRES_MS = 30 * 60_000L
    const val PODCASTS_MS = 5 * 60_000L
}

/** What a `refresh` call did. A failure never wipes cached data; the UI keeps showing it and adds a banner. */
sealed interface RefreshResult {
    /** [refreshed] is false when the cache was still fresh and no request was made. */
    data class Ok(val refreshed: Boolean = true) : RefreshResult

    /** The server could not be reached. */
    data object Offline : RefreshResult

    /** The server answered with an error, or the answer could not be read. [status] is 0 for client-side failures. */
    data class Error(val code: String, val message: String, val status: Int = 0) : RefreshResult

    val isSuccess: Boolean get() = this is Ok
}

internal fun Throwable.toRefreshResult(): RefreshResult = when (this) {
    is ApiException ->
        if (isNetwork || status == 0 && code == ApiException.NETWORK) RefreshResult.Offline
        else RefreshResult.Error(code, message ?: code, status)
    is SerializationException -> RefreshResult.Error("bad_response", message ?: "unreadable response")
    is IllegalArgumentException -> RefreshResult.Error("bad_response", message ?: "unreadable response")
    else -> RefreshResult.Error("unexpected", message ?: javaClass.simpleName)
}

/** Runs [block]; maps failures to a [RefreshResult] and lets cancellation through. */
internal suspend fun guarded(block: suspend () -> RefreshResult): RefreshResult = try {
    block()
} catch (e: CancellationException) {
    throw e
} catch (e: Exception) {
    e.toRefreshResult()
}

/** How far a paged list has been loaded from the server and whether more pages exist. */
data class PageInfo(val total: Int?, val loaded: Int) {
    val hasMore: Boolean get() = total != null && loaded < total
}

/** One page as the server returned it: [count] items and the server's [total]. */
internal data class PageResult(val count: Int, val total: Int?)

/**
 * TTL gate over `cache_meta` plus offset bookkeeping for paged lists.
 *
 * A key is fetched when it is missing, older than its TTL, or `force` is set. Calls for the same key are serialised
 * (a second caller waits and then finds the key fresh, so a screen reopening does not repeat the request). Paged lists
 * keep the number of items already loaded in `sync_state` (`offset:<key>`), so [loadMore] resumes at the right offset
 * even after a restart; the server `total` lives in `cache_meta.total`.
 */
@Singleton
internal class CacheGate @Inject constructor(
    private val meta: CacheMetaDao,
    private val syncState: SyncStateDao,
    private val time: TimeProvider,
) {
    private val locks = ConcurrentHashMap<String, Mutex>()
    private fun lock(key: String) = locks.getOrPut(key) { Mutex() }

    /** Fetches and stores through [block] (which returns the server total, if any) unless [key] is still fresh. */
    suspend fun refresh(key: String, ttlMs: Long, force: Boolean, block: suspend () -> Int?): RefreshResult =
        guarded {
            lock(key).withLock {
                if (!force) {
                    val fetchedAt = meta.fetchedAt(key)
                    if (fetchedAt != null && time.now() - fetchedAt in 0 until ttlMs) return@withLock RefreshResult.Ok(false)
                }
                val total = block()
                meta.touch(key, time.now(), total)
                RefreshResult.Ok(true)
            }
        }

    /** Loads page one of a paged list (subject to the TTL) and resets the offset to what that page returned. */
    suspend fun refreshFirstPage(
        key: String,
        ttlMs: Long,
        force: Boolean,
        pageSize: Int,
        fetch: suspend (offset: Int, limit: Int) -> PageResult,
    ): RefreshResult = refresh(key, ttlMs, force) {
        val page = fetch(0, pageSize)
        syncState.setLong(offsetKey(key), page.count.toLong())
        page.total
    }

    /** Loads the next page. Does nothing when everything is loaded; starts at page one when nothing was loaded yet. */
    suspend fun loadMore(
        key: String,
        ttlMs: Long,
        pageSize: Int,
        fetch: suspend (offset: Int, limit: Int) -> PageResult,
    ): RefreshResult = guarded {
        val offset = syncState.getLong(offsetKey(key))?.toInt()
        if (offset == null || meta.get(key) == null) {
            return@guarded refreshFirstPage(key, ttlMs, true, pageSize, fetch)
        }
        lock(key).withLock {
            val current = meta.get(key)
            val loaded = syncState.getLong(offsetKey(key))?.toInt() ?: 0
            val total = current?.total
            if (total != null && loaded >= total) return@withLock RefreshResult.Ok(false)
            val page = fetch(loaded, pageSize)
            syncState.setLong(offsetKey(key), (loaded + page.count).toLong())
            // Keep the original fetchedAt: loading page two does not make page one any fresher.
            meta.touch(key, current?.fetchedAt ?: time.now(), page.total ?: total)
            RefreshResult.Ok(true)
        }
    }

    fun observeInfo(key: String): Flow<PageInfo> =
        combine(meta.observe(key), syncState.observe(offsetKey(key))) { m, off ->
            PageInfo(m?.total, off?.toIntOrNull() ?: 0)
        }

    private fun offsetKey(key: String) = "offset:$key"
}

/** Json for values the data layer stores as text (home rows, me, flags). Read-tolerant, writes defaults. */
internal object StoreJson {
    val json: Json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }
}
