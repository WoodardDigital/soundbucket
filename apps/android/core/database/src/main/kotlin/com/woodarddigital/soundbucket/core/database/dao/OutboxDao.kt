package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.Query
import androidx.room.Transaction
import com.woodarddigital.soundbucket.core.database.entity.OutboxEntity
import kotlinx.coroutines.flow.Flow

@Dao
abstract class OutboxDao {
    @Insert
    abstract suspend fun insert(entry: OutboxEntity): Long

    @Query("DELETE FROM outbox WHERE dedupeKey = :dedupeKey")
    protected abstract suspend fun deleteByDedupeKey(dedupeKey: String)

    /**
     * Adds [entry]. With a non-null `dedupeKey` any earlier row with that key is dropped first, so the latest write
     * wins (progress per book, bookmark per id). Returns the new row id. A row currently being flushed is simply
     * deleted by its id afterwards, which is then a no-op.
     */
    @Transaction
    open suspend fun enqueue(entry: OutboxEntity): Long {
        entry.dedupeKey?.let { deleteByDedupeKey(it) }
        return insert(entry.copy(id = 0))
    }

    /** The pending row for [dedupeKey] (the latest if several somehow exist). */
    @Query("SELECT * FROM outbox WHERE dedupeKey = :dedupeKey ORDER BY id DESC LIMIT 1")
    abstract suspend fun findByDedupeKey(dedupeKey: String): OutboxEntity?

    /** Rows of the given [kinds] that may be tried at [now], oldest first. */
    @Query(
        "SELECT * FROM outbox WHERE kind IN (:kinds) AND nextAttemptAt <= :now ORDER BY id ASC LIMIT :limit",
    )
    abstract suspend fun peekBatch(kinds: List<String>, limit: Int, now: Long): List<OutboxEntity>

    @Query("SELECT * FROM outbox WHERE kind = :kind AND nextAttemptAt <= :now ORDER BY id ASC LIMIT :limit")
    abstract suspend fun peekBatch(kind: String, limit: Int, now: Long): List<OutboxEntity>

    /** The oldest row of [kind], due or not: ordered writes must never skip a row that is waiting out a backoff. */
    @Query("SELECT * FROM outbox WHERE kind = :kind ORDER BY id ASC LIMIT 1")
    abstract suspend fun first(kind: String): OutboxEntity?

    @Query("SELECT * FROM outbox WHERE kind = :kind ORDER BY id ASC")
    abstract suspend fun allOfKind(kind: String): List<OutboxEntity>

    /** Rewrites a row's payload in place, keeping its id (and so its place in the queue). */
    @Query("UPDATE outbox SET payload = :payload WHERE id = :id")
    abstract suspend fun updatePayload(id: Long, payload: String)

    @Query("SELECT * FROM outbox ORDER BY id ASC")
    abstract suspend fun getAll(): List<OutboxEntity>

    @Query("SELECT * FROM outbox WHERE id = :id")
    abstract suspend fun getById(id: Long): OutboxEntity?

    @Query("DELETE FROM outbox WHERE id IN (:ids)")
    abstract suspend fun deleteByIds(ids: List<Long>)

    /** Records a failed attempt: attempts + 1, the error, and when to retry. */
    @Query("UPDATE outbox SET attempts = attempts + 1, lastError = :error, nextAttemptAt = :nextAttemptAt WHERE id = :id")
    abstract suspend fun markFailed(id: Long, error: String?, nextAttemptAt: Long)

    /**
     * Marks a row whose request is about to go out (its `lastError` becomes [SENDING] unless it already failed once), so
     * a writer can tell a row that may already have reached the server from one that surely has not, even after a crash.
     */
    @Query("UPDATE outbox SET lastError = 'sending' WHERE id = :id AND lastError IS NULL")
    abstract suspend fun markSending(id: Long)

    @Query("SELECT COUNT(*) FROM outbox")
    abstract fun observeCount(): Flow<Int>

    @Query("SELECT COUNT(*) FROM outbox WHERE kind = :kind")
    abstract fun observeCount(kind: String): Flow<Int>

    @Query("SELECT COUNT(*) FROM outbox")
    abstract suspend fun count(): Int

    /** Earliest time a waiting row becomes due, or null when the outbox is empty (to schedule the next flush). */
    @Query("SELECT MIN(nextAttemptAt) FROM outbox")
    abstract suspend fun earliestNextAttemptAt(): Long?

    @Query("DELETE FROM outbox")
    abstract suspend fun deleteAll()

    companion object {
        /** The `lastError` of a row whose request went out and has not been answered (see [markSending]). */
        const val SENDING = "sending"
    }
}
