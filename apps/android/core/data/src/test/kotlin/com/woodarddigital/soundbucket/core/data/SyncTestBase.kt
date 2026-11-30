package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.database.entity.OutboxEntity
import com.woodarddigital.soundbucket.core.model.Bookmark
import com.woodarddigital.soundbucket.core.model.EntryError
import com.woodarddigital.soundbucket.core.model.PlayEntry
import com.woodarddigital.soundbucket.core.model.ProgressRow
import com.woodarddigital.soundbucket.core.model.SyncBookmarkOp
import com.woodarddigital.soundbucket.core.model.SyncBookmarkResult
import com.woodarddigital.soundbucket.core.model.SyncPlayResult
import com.woodarddigital.soundbucket.core.model.SyncProgressEntry
import com.woodarddigital.soundbucket.core.model.SyncProgressResult
import com.woodarddigital.soundbucket.core.model.SyncRequest
import com.woodarddigital.soundbucket.core.model.SyncResponse
import com.woodarddigital.soundbucket.core.network.SoundBucketJson
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.RecordedRequest

abstract class SyncTestBase : DataTestBase() {
    internal val lock = OutboxLock()
    protected val trigger = FakeTrigger()
    protected val logger = RecordingLogger()

    protected fun engine(allowed: Boolean = true, offsetMs: Long = 0) = SyncEngine(
        progressApi, db.outboxDao(), db.progressDao(), db.bookmarkDao(), db.likesDao(), db.syncStateDao(),
        clock(offsetMs), time, { allowed }, logger, lock, NoOpFlusher, PendingWrites(db.outboxDao()),
    )

    protected fun writer(offsetMs: Long = 0) = RoomOutboxWriter(
        db.outboxDao(), db.progressDao(), db.bookmarkDao(), clock(offsetMs), time, { "device-1" }, trigger, lock,
    )

    protected fun syncRequest(r: RecordedRequest): SyncRequest =
        SoundBucketJson.decodeFromString(SyncRequest.serializer(), r.body.clone().readUtf8())

    protected fun progressEntry(id: String, at: Long = time.now, pos: Long = 100, listened: Long? = null, type: String = "book") =
        SyncProgressEntry(id, type, pos, 10_000, false, at, "device-1", listened, null)

    protected fun insertProgressRows(count: Int, at: Long = time.now): Unit = runBlocking {
        repeat(count) { i ->
            val e = progressEntry("item-$i", at)
            db.outboxDao().enqueue(
                OutboxEntity(
                    kind = "progress",
                    payload = StoreJson.json.encodeToString(SyncProgressEntry.serializer(), e),
                    createdAt = time.now(),
                    dedupeKey = progressDedupeKey("book", e.itemId),
                ),
            )
        }
    }

    protected fun row(id: String, pos: Long, at: Long, server: Long? = null, type: String = "book", finished: Boolean = false) =
        ProgressRow(type, id, pos, 10_000, finished, if (finished) at else null, at, server)

    /** Answers every entry as applied, echoing it back as the winning row. */
    protected fun applyAll(req: RecordedRequest): MockResponse {
        val r = syncRequest(req)
        val response = SyncResponse(
            progress = r.progress.map {
                SyncProgressResult(it.itemId, it.targetType, true, row(it.itemId, it.positionMs, it.clientUpdatedAt, server = 5_000))
            },
            bookmarks = r.bookmarks.map { SyncBookmarkResult(it.id, true, null, null) },
            plays = r.plays.map { SyncPlayResult(it.clientId, true, null) },
        )
        return json(SoundBucketJson.encodeToString(SyncResponse.serializer(), response))
    }

    protected fun syncResponse(
        progress: List<SyncProgressResult> = emptyList(),
        bookmarks: List<SyncBookmarkResult> = emptyList(),
        plays: List<SyncPlayResult> = emptyList(),
    ) = json(SoundBucketJson.encodeToString(SyncResponse.serializer(), SyncResponse(progress, bookmarks, plays)))

    protected fun err(code: String) = EntryError(code)

    protected fun bookmark(id: String, item: String = "b1", pos: Long = 10, at: Long, deleted: Long? = null, server: Long? = null, note: String = "") =
        Bookmark(id, item, pos, note, at, at, deleted, server)

    protected fun playEntry(id: String) = PlayEntry(id, "t1", "album", "al1", 1, 40_000, "device-1")

    protected fun bookmarkOp(id: String, at: Long): SyncBookmarkOp = SyncBookmarkOp.Upsert(id, "b1", 1, "", at)
}
