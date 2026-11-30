package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.dao.BookmarkDao
import com.woodarddigital.soundbucket.core.database.dao.OutboxDao
import com.woodarddigital.soundbucket.core.database.dao.ProgressDao
import com.woodarddigital.soundbucket.core.database.entity.BookmarkEntity
import com.woodarddigital.soundbucket.core.database.entity.OutboxEntity
import com.woodarddigital.soundbucket.core.database.entity.ProgressEntity
import com.woodarddigital.soundbucket.core.model.PlayEntry
import com.woodarddigital.soundbucket.core.model.SyncBookmarkOp
import com.woodarddigital.soundbucket.core.model.SyncProgressEntry
import com.woodarddigital.soundbucket.core.model.TargetType
import com.woodarddigital.soundbucket.core.network.ServerClock
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.sync.withLock

const val MAX_LISTENED_MS = 6 * 60 * 60 * 1000L

/** The dedupe key of a book or episode progress row in the outbox. */
fun progressDedupeKey(targetType: String, itemId: String) = "progress:$targetType:$itemId"

fun bookmarkDedupeKey(id: String) = "bookmark:$id"

/**
 * Coalesces two unsent progress writes for one item, as the web queue does (inventory 4.3): the larger
 * `clientUpdatedAt` wins and a tie goes to [incoming]; unsent `listenedMs` is summed and capped at 6 h so no listening
 * time is lost to coalescing; `streamed` is false only when both writes were offline (any streamed time keeps it true).
 */
fun mergeProgress(existing: SyncProgressEntry?, incoming: SyncProgressEntry): SyncProgressEntry {
    if (existing == null) return incoming
    val newer = if (incoming.clientUpdatedAt >= existing.clientUpdatedAt) incoming else existing
    val listened = ((existing.listenedMs ?: 0) + (incoming.listenedMs ?: 0)).coerceAtMost(MAX_LISTENED_MS)
    val offline = existing.streamed == false && incoming.streamed == false
    val streamed = when {
        offline -> false
        existing.streamed != null || incoming.streamed != null -> true
        else -> null
    }
    return newer.copy(listenedMs = listened.takeIf { it > 0 }, streamed = streamed)
}

/** Latest bookmark op per id wins by `clientUpdatedAt`; a tie goes to [incoming]. */
fun mergeBookmark(existing: SyncBookmarkOp?, incoming: SyncBookmarkOp): SyncBookmarkOp =
    if (existing != null && existing.clientUpdatedAt > incoming.clientUpdatedAt) existing else incoming

/**
 * The write side of sync. Each call stamps the write with the server's clock ([ServerClock.now]), applies it to Room
 * first (so the UI shows it at once, even offline), then queues it in the outbox and asks for a flush.
 */
interface OutboxWriter {
    /**
     * Saves a listening position for a book or episode. [listenedMs] is the time listened since the last write (it
     * feeds history and is summed while unsent). Set [streamed] false when played from a downloaded copy. Pass
     * `requestFlush = false` for frequent saves that should wait for the next flush.
     */
    suspend fun enqueueProgress(
        itemId: String,
        targetType: String = TargetType.BOOK,
        positionMs: Long,
        durationMs: Long,
        isFinished: Boolean,
        listenedMs: Long? = null,
        streamed: Boolean? = null,
        requestFlush: Boolean = true,
    )

    /** Creates or edits a bookmark; returns its id. Pass [id] (and [createdAt]) to edit or to undo a delete. */
    suspend fun enqueueBookmarkUpsert(
        itemId: String,
        positionMs: Long,
        note: String = "",
        id: String = UUID.randomUUID().toString(),
        createdAt: Long? = null,
    ): String

    suspend fun enqueueBookmarkDelete(id: String)

    /** Queues a music play for history; returns its client id (replaying a play is safe). */
    suspend fun enqueuePlay(
        trackId: String,
        contextType: String?,
        contextId: String?,
        startedAt: Long,
        listenedMs: Long,
        streamed: Boolean? = null,
    ): String
}

@Singleton
class RoomOutboxWriter @Inject internal constructor(
    private val outbox: OutboxDao,
    private val progress: ProgressDao,
    private val bookmarks: BookmarkDao,
    private val serverClock: ServerClock,
    private val time: TimeProvider,
    private val deviceIds: DeviceIdProvider,
    private val trigger: SyncTrigger,
    private val lock: OutboxLock,
) : OutboxWriter {

    override suspend fun enqueueProgress(
        itemId: String,
        targetType: String,
        positionMs: Long,
        durationMs: Long,
        isFinished: Boolean,
        listenedMs: Long?,
        streamed: Boolean?,
        requestFlush: Boolean,
    ) {
        val device = deviceIds.deviceId()
        lock.mutex.withLock {
            val existing = progress.get(targetType, itemId)
            var at = serverClock.now()
            // Two writes in the same millisecond must not tie: a tie would keep the older position locally.
            if (existing != null && existing.clientUpdatedAt == at) at += 1
            progress.upsertIfNewer(
                ProgressEntity(
                    targetType = targetType,
                    targetId = itemId,
                    positionMs = positionMs,
                    durationMs = durationMs,
                    isFinished = isFinished,
                    finishedAt = existing?.finishedAt ?: if (isFinished) at else null,
                    clientUpdatedAt = at,
                    serverUpdatedAt = null,
                ),
            )
            val entry = SyncProgressEntry(
                itemId = itemId,
                targetType = targetType,
                positionMs = positionMs,
                durationMs = durationMs,
                isFinished = isFinished,
                clientUpdatedAt = at,
                deviceId = device,
                listenedMs = listenedMs?.coerceIn(0, MAX_LISTENED_MS)?.takeIf { it > 0 },
                streamed = streamed,
            )
            val key = progressDedupeKey(targetType, itemId)
            val pending = outbox.findByDedupeKey(key)?.let { decode(it, SyncProgressEntry.serializer()) }
            val merged = mergeProgress(pending, entry)
            outbox.enqueue(row(OutboxKind.PROGRESS, key, StoreJson.json.encodeToString(SyncProgressEntry.serializer(), merged)))
        }
        if (requestFlush) trigger.request()
    }

    override suspend fun enqueueBookmarkUpsert(
        itemId: String,
        positionMs: Long,
        note: String,
        id: String,
        createdAt: Long?,
    ): String {
        lock.mutex.withLock {
            val at = serverClock.now()
            val existing = bookmarks.get(id)
            bookmarks.upsertIfNotOlder(
                BookmarkEntity(
                    id = id,
                    itemId = itemId,
                    positionMs = positionMs,
                    note = note.take(MAX_NOTE),
                    createdAt = existing?.createdAt ?: createdAt ?: at,
                    updatedAt = at,
                    deletedAt = null,
                ),
            )
            queueBookmark(SyncBookmarkOp.Upsert(id, itemId, positionMs, note.take(MAX_NOTE), at))
        }
        trigger.request()
        return id
    }

    override suspend fun enqueueBookmarkDelete(id: String) {
        lock.mutex.withLock {
            val at = serverClock.now()
            // Unknown locally (never cached): the delete still goes to the server.
            bookmarks.markDeleted(id, at)
            queueBookmark(SyncBookmarkOp.Delete(id, at))
        }
        trigger.request()
    }

    private suspend fun queueBookmark(op: SyncBookmarkOp) {
        val key = bookmarkDedupeKey(op.id)
        val pending = outbox.findByDedupeKey(key)?.let { decode(it, SyncBookmarkOp.serializer()) }
        val winner = mergeBookmark(pending, op)
        outbox.enqueue(row(OutboxKind.BOOKMARK, key, StoreJson.json.encodeToString(SyncBookmarkOp.serializer(), winner)))
    }

    override suspend fun enqueuePlay(
        trackId: String,
        contextType: String?,
        contextId: String?,
        startedAt: Long,
        listenedMs: Long,
        streamed: Boolean?,
    ): String {
        val clientId = UUID.randomUUID().toString()
        val play = PlayEntry(
            clientId = clientId,
            trackId = trackId,
            contextType = contextType,
            contextId = contextId,
            startedAt = startedAt,
            listenedMs = listenedMs.coerceIn(0, MAX_LISTENED_MS),
            deviceId = deviceIds.deviceId(),
            streamed = streamed,
        )
        lock.mutex.withLock {
            // Plays are immutable and have no dedupe key: every play is its own row.
            outbox.enqueue(row(OutboxKind.PLAY, null, StoreJson.json.encodeToString(PlayEntry.serializer(), play)))
        }
        trigger.request()
        return clientId
    }

    private fun row(kind: String, dedupeKey: String?, payload: String) =
        OutboxEntity(kind = kind, payload = payload, createdAt = time.now(), dedupeKey = dedupeKey)

    private fun <T> decode(row: OutboxEntity, serializer: kotlinx.serialization.KSerializer<T>): T? =
        runCatching { StoreJson.json.decodeFromString(serializer, row.payload) }.getOrNull()

    private companion object {
        const val MAX_NOTE = 500
    }
}
