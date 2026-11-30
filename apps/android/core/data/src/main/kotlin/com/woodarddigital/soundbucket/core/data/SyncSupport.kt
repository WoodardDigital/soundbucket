package com.woodarddigital.soundbucket.core.data

import android.util.Log
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.TokenStore
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * `outbox.kind` values. The three lists of `POST /api/sync`, and [OP]: one ordered write against its own route (likes,
 * playlist edits, follows, pins, preferences), replayed oldest first (see `WriteOp`).
 */
object OutboxKind {
    const val PROGRESS = "progress"
    const val BOOKMARK = "bookmark"
    const val PLAY = "play"
    const val OP = "op"
    val SYNC_KINDS = listOf(PROGRESS, BOOKMARK, PLAY)
}

/** Asks for a sync to run soon. The writer depends on this, not on WorkManager, so it stays testable. */
fun interface SyncTrigger {
    fun request()
}

/** This install's id, sent with every progress and play write. */
fun interface DeviceIdProvider {
    suspend fun deviceId(): String
}

/** True when there is a token and a configured server: the only time syncing makes sense. */
fun interface SyncGate {
    suspend fun canSync(): Boolean
}

/** Where dropped outbox entries and sync problems are reported. */
fun interface SyncLogger {
    fun log(message: String)
}

internal class AndroidSyncLogger : SyncLogger {
    override fun log(message: String) {
        Log.w("SoundBucketSync", message)
    }
}

internal class DefaultSyncGate(private val tokens: TokenStore, private val settings: ClientSettings) : SyncGate {
    override suspend fun canSync(): Boolean = tokens.token() != null && settings.currentServer() != null
}

/**
 * Serialises changes to outbox rows between the writer (coalescing a new write into the pending one) and the engine
 * (settling a flushed row), so a settle never races a merge.
 */
@Singleton
internal class OutboxLock @Inject constructor() {
    val mutex = Mutex()

    /**
     * Bumped (under [mutex]) every time a like or unlike reached the server and its op left the outbox. A refresh of the
     * liked ids that read the server before such a bump would undo that like, so it skips its replace instead.
     */
    @Volatile
    var likeWrites: Long = 0
}

/** [id], or the server id it became when it is a `local-` playlist whose create has been sent. */
internal suspend fun com.woodarddigital.soundbucket.core.database.dao.PlaylistDao.resolve(id: String): String =
    if (isLocalPlaylistId(id)) aliasFor(id) ?: id else id

/** Exponential backoff shared by the whole-request and per-entry retry rules: `5 s * 2^(n-1)`, at most 5 minutes. */
object Backoff {
    const val BASE_MS = 5_000L
    const val MAX_MS = 5 * 60_000L

    /** Delay after the [failures]-th consecutive failure (1-based). */
    fun delayMs(failures: Int): Long {
        if (failures <= 0) return 0
        val shift = (failures - 1).coerceAtMost(16)
        return (BASE_MS shl shift).coerceAtMost(MAX_MS)
    }
}

/**
 * Fetches the server's liked ids and stores them with the unsent likes applied on top. The reconcile and the replace run
 * under the outbox lock, so a like made meanwhile is seen in the outbox; a like the flusher delivered after [fetch] read
 * the server (it bumps [OutboxLock.likeWrites]) skips the replace, because that answer is already out of date.
 * Returns what [fetch] returned.
 */
internal suspend fun <T> replaceLikedIds(
    lock: OutboxLock,
    likes: com.woodarddigital.soundbucket.core.database.dao.LikesDao,
    pending: PendingWrites,
    fetch: suspend () -> T,
    ids: (T) -> List<String>,
): T {
    val seen = lock.likeWrites
    val answer = fetch()
    lock.mutex.withLock { if (lock.likeWrites == seen) likes.replaceAll(pending.reconcileLikes(ids(answer))) }
    return answer
}
