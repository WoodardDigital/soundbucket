package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.BookmarkDao
import com.woodarddigital.soundbucket.core.database.dao.LikesDao
import com.woodarddigital.soundbucket.core.database.dao.OutboxDao
import com.woodarddigital.soundbucket.core.database.dao.ProgressDao
import com.woodarddigital.soundbucket.core.database.dao.SyncStateDao
import com.woodarddigital.soundbucket.core.database.entity.OutboxEntity
import com.woodarddigital.soundbucket.core.model.Bookmark
import com.woodarddigital.soundbucket.core.model.PlayEntry
import com.woodarddigital.soundbucket.core.model.ProgressRow
import com.woodarddigital.soundbucket.core.model.SyncBookmarkOp
import com.woodarddigital.soundbucket.core.model.SyncErrors
import com.woodarddigital.soundbucket.core.model.SyncProgressEntry
import com.woodarddigital.soundbucket.core.model.SyncRequest
import com.woodarddigital.soundbucket.core.model.SyncResponse
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.ProgressApi
import com.woodarddigital.soundbucket.core.network.ServerClock
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer

/** What the sync UI (a banner, a settings row) can show. [pending] counts every unsent write. */
data class SyncStatus(
    val pending: Int = 0,
    val syncing: Boolean = false,
    val lastError: String? = null,
    val lastSyncedAt: Long? = null,
)

sealed interface FlushResult {
    /** Nothing was due. */
    data object Idle : FlushResult

    /** [requests] calls to `/api/sync` carried [entries] writes. */
    data class Flushed(val requests: Int, val entries: Int) : FlushResult

    /** An earlier whole-request failure is still being waited out. */
    data class Backoff(val untilMs: Long) : FlushResult

    /** 401: sync stops until the session layer signs in again. */
    data object Unauthorized : FlushResult

    /** The whole request failed (network, 429, 5xx, ...); rows are kept and the next try is at [retryAtMs]. */
    data class Failed(val code: String, val retryAtMs: Long) : FlushResult
}

sealed interface PullResult {
    data class Done(val progressRows: Int, val bookmarkRows: Int, val likeIds: Int) : PullResult
    data object Unauthorized : PullResult
    data class Failed(val code: String) : PullResult
}

sealed interface SyncResult {
    data object Done : SyncResult

    /** Not signed in or no server: nothing was attempted. */
    data object Skipped : SyncResult
    data object Unauthorized : SyncResult

    /** A transient failure: a worker should retry later. */
    data class Retry(val reason: String) : SyncResult
}

/** Keys in `sync_state`. */
internal object SyncKeys {
    const val PROGRESS_SINCE = "progressSince"
    const val BOOKMARKS_SINCE = "bookmarksSince"
    const val LIKES_UPDATED_AT = "likesUpdatedAt"
    const val LAST_SYNCED_AT = "lastSyncedAt"
}

/**
 * Pushes the outbox through `POST /api/sync` and pulls what other devices changed. Never polls: it runs when a
 * [SyncWorker] (or a test) calls [syncNow].
 *
 * **Push** ([flush]): each request carries up to 200 due rows per list; a settled entry (the server answered it
 * without an error, applied or not) is removed only if the stored row is still the one sent. Permanent per-entry errors
 * ([SyncErrors.PERMANENT]) drop the row, other per-entry errors keep it with a per-row backoff. A whole-request failure
 * keeps everything and backs off `5 s * 2^(n-1)` up to 5 minutes (at least `Retry-After`).
 *
 * **Pull** ([pull]): progress and bookmarks changed since a cursor, and the liked ids.
 *
 * Cursors: `GET /api/progress?updatedSince=` filters on the *server's* write time. When the rows carry
 * `serverUpdatedAt` the cursor becomes the largest one seen. An older server omits it; then the cursor falls back to
 * the pre-request [ServerClock.now] minus [CURSOR_OVERLAP_MS]. The overlap covers the gap between the server stamping
 * a row and us reading the clock (request latency, the clock-offset tolerance of up to 2 minutes), and re-pulling
 * rows inside the overlap is harmless because merging is last-write-wins and idempotent. The cursor never moves
 * backwards and stays put on an empty answer.
 */
@Singleton
class SyncEngine @Inject internal constructor(
    private val api: ProgressApi,
    private val outbox: OutboxDao,
    private val progress: ProgressDao,
    private val bookmarks: BookmarkDao,
    private val likes: LikesDao,
    private val syncState: SyncStateDao,
    private val serverClock: ServerClock,
    private val time: TimeProvider,
    private val gate: SyncGate,
    private val logger: SyncLogger,
    private val lock: OutboxLock,
    private val ops: OpFlusher,
    private val pending: PendingWrites,
) {
    private val runMutex = Mutex()
    private val ui = MutableStateFlow(UiState())

    @Volatile
    private var failures = 0

    @Volatile
    private var nextAllowedAt = 0L

    @Volatile
    private var bookmarksPullUnsupported = false

    private data class UiState(val syncing: Boolean = false, val lastError: String? = null)

    val status: Flow<SyncStatus> = combine(
        outbox.observeCount(),
        ui,
        syncState.observe(SyncKeys.LAST_SYNCED_AT),
    ) { pending, state, last ->
        SyncStatus(pending, state.syncing, state.lastError, last?.toLongOrNull())
    }

    /** Forgets the whole-request backoff. Called when the network returns or the user signs in. */
    fun resetBackoff() {
        failures = 0
        nextAllowedAt = 0
    }

    /** Runs [block] while no sync is running or can start (used to wipe local data on sign-out). */
    internal suspend fun <T> whilePaused(block: suspend () -> T): T = runMutex.withLock {
        resetBackoff()
        bookmarksPullUnsupported = false
        ui.value = UiState()
        block()
    }

    /** Flush then pull, one at a time. */
    suspend fun syncNow(): SyncResult = runMutex.withLock {
        if (!gate.canSync()) return@withLock SyncResult.Skipped
        ui.value = ui.value.copy(syncing = true)
        try {
            when (val f = flushLocked()) {
                FlushResult.Unauthorized -> return@withLock fail("unauthorized", SyncResult.Unauthorized)
                is FlushResult.Failed -> return@withLock fail(f.code, SyncResult.Retry(f.code))
                is FlushResult.Backoff -> return@withLock SyncResult.Retry("backoff")
                is FlushResult.Idle, is FlushResult.Flushed -> Unit
            }
            when (val o = ops.flush()) {
                OpFlushResult.Unauthorized -> return@withLock fail("unauthorized", SyncResult.Unauthorized)
                is OpFlushResult.Failed -> return@withLock fail(o.code, SyncResult.Retry(o.code))
                is OpFlushResult.Backoff -> return@withLock SyncResult.Retry("backoff")
                OpFlushResult.Idle, is OpFlushResult.Sent -> Unit
            }
            when (val p = pullLocked()) {
                PullResult.Unauthorized -> fail("unauthorized", SyncResult.Unauthorized)
                is PullResult.Failed -> fail(p.code, SyncResult.Retry(p.code))
                is PullResult.Done -> {
                    syncState.setLong(SyncKeys.LAST_SYNCED_AT, time.now())
                    ui.value = UiState(syncing = true, lastError = null)
                    SyncResult.Done
                }
            }
        } finally {
            ui.value = ui.value.copy(syncing = false)
        }
    }

    private fun fail(code: String, result: SyncResult): SyncResult {
        ui.value = ui.value.copy(lastError = code)
        return result
    }

    suspend fun flush(): FlushResult = runMutex.withLock { flushLocked() }

    suspend fun pull(): PullResult = runMutex.withLock { pullLocked() }

    // ---------------------------------------------------------------- push

    private suspend fun flushLocked(): FlushResult {
        val start = time.now()
        if (nextAllowedAt > start) return FlushResult.Backoff(nextAllowedAt)
        var requests = 0
        var entries = 0
        repeat(MAX_REQUESTS_PER_FLUSH) {
            val now = time.now()
            val progressRows = outbox.peekBatch(OutboxKind.PROGRESS, BATCH_LIMIT, now)
            val bookmarkRows = outbox.peekBatch(OutboxKind.BOOKMARK, BATCH_LIMIT, now)
            val playRows = outbox.peekBatch(OutboxKind.PLAY, BATCH_LIMIT, now)
            if (progressRows.isEmpty() && bookmarkRows.isEmpty() && playRows.isEmpty()) {
                return if (requests == 0) FlushResult.Idle else FlushResult.Flushed(requests, entries)
            }
            val progressPairs = parse(progressRows, SyncProgressEntry.serializer())
            val bookmarkPairs = parse(bookmarkRows, SyncBookmarkOp.serializer())
            val playPairs = parse(playRows, PlayEntry.serializer())
            val sent = progressPairs.size + bookmarkPairs.size + playPairs.size
            if (sent == 0) return@repeat // everything due was unreadable and has been dropped; look again

            val response = try {
                api.sync(
                    SyncRequest(
                        progress = progressPairs.map { it.second },
                        bookmarks = bookmarkPairs.map { it.second },
                        plays = playPairs.map { it.second },
                    ),
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (e.status == 401) return FlushResult.Unauthorized
                return wholeRequestFailed(e.code, e.retryAfterSec)
            } catch (e: Exception) {
                logger.log("sync request failed: $e")
                return wholeRequestFailed("bad_response", null)
            }
            failures = 0
            nextAllowedAt = 0
            requests++
            entries += sent
            // Once the server has answered, finish recording the outcome even if the caller is cancelled: a
            // half-recorded flush would send listened time twice.
            withContext(NonCancellable) { interpret(response, progressPairs, bookmarkPairs, playPairs) }
        }
        return FlushResult.Flushed(requests, entries)
    }

    private fun wholeRequestFailed(code: String, retryAfterSec: Int?): FlushResult.Failed {
        failures++
        val delay = maxOf(Backoff.delayMs(failures), (retryAfterSec ?: 0) * 1000L)
        nextAllowedAt = time.now() + delay
        return FlushResult.Failed(code, nextAllowedAt)
    }

    /** Decodes rows; an unreadable row can never be sent, so it is dropped and logged. */
    private suspend fun <T> parse(rows: List<OutboxEntity>, serializer: KSerializer<T>): List<Pair<OutboxEntity, T>> {
        val ok = ArrayList<Pair<OutboxEntity, T>>(rows.size)
        val bad = ArrayList<Long>()
        for (row in rows) {
            val value = runCatching { StoreJson.json.decodeFromString(serializer, row.payload) }.getOrNull()
            if (value == null) bad += row.id else ok += row to value
        }
        if (bad.isNotEmpty()) {
            logger.log("dropping ${bad.size} unreadable outbox row(s)")
            outbox.deleteByIds(bad)
        }
        return ok
    }

    private suspend fun interpret(
        response: SyncResponse,
        progressPairs: List<Pair<OutboxEntity, SyncProgressEntry>>,
        bookmarkPairs: List<Pair<OutboxEntity, SyncBookmarkOp>>,
        playPairs: List<Pair<OutboxEntity, PlayEntry>>,
    ) {
        val progressResults = response.progress.associateBy { progressDedupeKey(it.targetType, it.itemId) }
        for ((row, sent) in progressPairs) {
            val r = progressResults[progressDedupeKey(sent.targetType, sent.itemId)]
            when {
                r == null -> keep(row, "no_result")
                r.error != null -> handleError(row, r.error!!.code) { settleProgress(row, sent) }
                else -> {
                    r.progress?.let { mergeProgressRow(it, sent) }
                    settleProgress(row, sent)
                }
            }
        }

        val bookmarkResults = response.bookmarks.associateBy { it.id }
        for ((row, sent) in bookmarkPairs) {
            val r = bookmarkResults[sent.id]
            when {
                r == null -> keep(row, "no_result")
                r.error != null -> handleError(row, r.error!!.code) { settleBookmark(row, sent) }
                else -> {
                    r.bookmark?.let { mergeBookmarkRow(it, row.id) }
                    settleBookmark(row, sent)
                }
            }
        }

        val playResults = response.plays.associateBy { it.clientId }
        for ((row, sent) in playPairs) {
            val r = playResults[sent.clientId]
            when {
                r == null -> keep(row, "no_result")
                r.error != null -> handleError(row, r.error!!.code) { outbox.deleteByIds(listOf(row.id)) }
                // recorded = false means the server already had it: success all the same.
                else -> outbox.deleteByIds(listOf(row.id))
            }
        }
    }

    private suspend fun handleError(row: OutboxEntity, code: String, drop: suspend () -> Unit) {
        if (SyncErrors.isPermanent(code)) {
            logger.log("dropping ${row.kind} outbox entry ${row.dedupeKey ?: row.id}: $code")
            drop()
        } else {
            keep(row, code)
        }
    }

    private suspend fun keep(row: OutboxEntity, code: String) {
        outbox.markFailed(row.id, code, time.now() + Backoff.delayMs(row.attempts + 1))
    }

    /** Merges the winning row the server sent back; a newer local write (pending or not) is never overwritten. */
    private suspend fun mergeProgressRow(row: ProgressRow, sent: SyncProgressEntry) {
        val stored = progress.upsertIfNewer(row.toEntity())
        if (!stored) {
            // Our own write (tie): record the server's acknowledgement on it.
            val ack = row.serverUpdatedAt ?: serverClock.now()
            progress.markServerUpdated(sent.targetType, sent.itemId, row.clientUpdatedAt, ack)
        }
    }

    private suspend fun mergeBookmarkRow(bookmark: Bookmark, sentRowId: Long) {
        if (pendingBookmarkNewer(bookmark.id, bookmark.updatedAt, exceptRowId = sentRowId)) return
        bookmarks.upsertIfNotOlder(bookmark.toEntity())
    }

    /** Removes the sent progress row if untouched; if a newer write coalesced into it meanwhile, keeps that one. */
    private suspend fun settleProgress(row: OutboxEntity, sent: SyncProgressEntry) = lock.mutex.withLock {
        val key = row.dedupeKey ?: return@withLock
        val current = outbox.findByDedupeKey(key) ?: return@withLock
        if (current.id == row.id) {
            outbox.deleteByIds(listOf(row.id))
            return@withLock
        }
        val now = runCatching { StoreJson.json.decodeFromString(SyncProgressEntry.serializer(), current.payload) }.getOrNull()
        when {
            now == null -> Unit
            now.clientUpdatedAt == sent.clientUpdatedAt -> outbox.deleteByIds(listOf(current.id))
            else -> {
                // The newer row absorbed the listened time we just sent; do not send it twice.
                val remaining = ((now.listenedMs ?: 0) - (sent.listenedMs ?: 0)).takeIf { it > 0 }
                if (remaining != now.listenedMs) {
                    val updated = StoreJson.json.encodeToString(
                        SyncProgressEntry.serializer(),
                        now.copy(listenedMs = remaining),
                    )
                    outbox.enqueue(current.copy(payload = updated))
                }
            }
        }
    }

    private suspend fun settleBookmark(row: OutboxEntity, sent: SyncBookmarkOp) = lock.mutex.withLock {
        val key = row.dedupeKey ?: return@withLock
        val current = outbox.findByDedupeKey(key) ?: return@withLock
        if (current.id == row.id) {
            outbox.deleteByIds(listOf(row.id))
            return@withLock
        }
        val now = runCatching { StoreJson.json.decodeFromString(SyncBookmarkOp.serializer(), current.payload) }.getOrNull()
        if (now != null && now.clientUpdatedAt == sent.clientUpdatedAt && now::class == sent::class) {
            outbox.deleteByIds(listOf(current.id))
        }
    }

    /** A bookmark write for [id] is waiting in the outbox and is newer than [incomingUpdatedAt]. */
    private suspend fun pendingBookmarkNewer(id: String, incomingUpdatedAt: Long, exceptRowId: Long? = null): Boolean {
        val row = outbox.findByDedupeKey(bookmarkDedupeKey(id)) ?: return false
        if (row.id == exceptRowId) return false
        val op = runCatching { StoreJson.json.decodeFromString(SyncBookmarkOp.serializer(), row.payload) }.getOrNull()
            ?: return false
        return op.clientUpdatedAt > incomingUpdatedAt
    }

    // ---------------------------------------------------------------- pull

    private suspend fun pullLocked(): PullResult {
        var progressRows = 0
        var bookmarkRows = 0
        var likeIds = 0
        try {
            progressRows = pullProgress()
            bookmarkRows = pullBookmarks()
            likeIds = pullLikes()
        } catch (e: CancellationException) {
            throw e
        } catch (e: ApiException) {
            return if (e.status == 401) PullResult.Unauthorized else PullResult.Failed(e.code)
        } catch (e: Exception) {
            return PullResult.Failed("bad_response")
        }
        return PullResult.Done(progressRows, bookmarkRows, likeIds)
    }

    private suspend fun pullProgress(): Int {
        val since = syncState.getLong(SyncKeys.PROGRESS_SINCE) ?: 0L
        val before = serverClock.now()
        val rows = api.progress(since).progress
        // Strictly newer wins and ties keep the stored row, so a pending newer local write is never overwritten.
        progress.upsertAllIfNewer(rows.map { it.toEntity() })
        for (r in rows) {
            val server = r.serverUpdatedAt ?: continue
            progress.markServerUpdated(r.targetType, r.targetId, r.clientUpdatedAt, server)
        }
        advanceCursor(SyncKeys.PROGRESS_SINCE, since, before, rows.map { it.serverUpdatedAt })
        return rows.size
    }

    private suspend fun pullBookmarks(): Int {
        if (bookmarksPullUnsupported) return 0
        val since = syncState.getLong(SyncKeys.BOOKMARKS_SINCE) ?: 0L
        val before = serverClock.now()
        val rows = try {
            api.bookmarks(since).bookmarks
        } catch (e: ApiException) {
            if (e.status == 404) {
                // An older server without /api/bookmarks: skip quietly; the detail screen refetches instead.
                bookmarksPullUnsupported = true
                return 0
            }
            throw e
        }
        for (b in rows) {
            if (pendingBookmarkNewer(b.id, b.updatedAt)) continue
            bookmarks.upsertIfNotOlder(b.toEntity())
        }
        advanceCursor(SyncKeys.BOOKMARKS_SINCE, since, before, rows.map { it.serverUpdatedAt })
        return rows.size
    }

    private suspend fun pullLikes(): Int {
        val r = replaceLikedIds(lock, likes, pending, { api.likeIds() }) { it.ids }
        if (r.updatedAt != null) syncState.setLong(SyncKeys.LIKES_UPDATED_AT, r.updatedAt!!) else syncState.delete(SyncKeys.LIKES_UPDATED_AT)
        return r.ids.size
    }

    private suspend fun advanceCursor(key: String, since: Long, before: Long, serverStamps: List<Long?>) {
        val next = when {
            serverStamps.isEmpty() -> since
            serverStamps.all { it != null } -> maxOf(since, serverStamps.maxOf { it!! })
            else -> maxOf(since, before - CURSOR_OVERLAP_MS)
        }
        if (next != since || syncState.get(key) == null) syncState.setLong(key, next)
    }

    companion object {
        const val BATCH_LIMIT = 200

        /** Safety net on the re-flush loop; 50 requests is 10 000 entries per list. */
        const val MAX_REQUESTS_PER_FLUSH = 50
        const val CURSOR_OVERLAP_MS = 2 * 60_000L
    }
}
