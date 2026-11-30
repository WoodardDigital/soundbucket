package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.ProgressEntity
import kotlinx.coroutines.flow.Flow

@Dao
abstract class ProgressDao {
    @Query("SELECT * FROM progress WHERE targetType = :targetType AND targetId = :targetId")
    abstract fun observe(targetType: String, targetId: String): Flow<ProgressEntity?>

    @Query("SELECT * FROM progress WHERE targetType = :targetType AND targetId = :targetId")
    abstract suspend fun get(targetType: String, targetId: String): ProgressEntity?

    @Query("SELECT * FROM progress WHERE targetType = :targetType AND targetId IN (:targetIds)")
    abstract fun observeForIds(targetType: String, targetIds: List<String>): Flow<List<ProgressEntity>>

    @Query("SELECT * FROM progress WHERE targetType = :targetType ORDER BY clientUpdatedAt DESC")
    abstract fun observeAll(targetType: String): Flow<List<ProgressEntity>>

    @Upsert
    protected abstract suspend fun upsert(progress: ProgressEntity)

    /**
     * Last-write-wins: stores [progress] only when its `clientUpdatedAt` is strictly newer than the stored row's (or
     * there is no row). A tie keeps the stored row. Returns whether it was stored. Used for local saves and server rows.
     */
    @Transaction
    open suspend fun upsertIfNewer(progress: ProgressEntity): Boolean {
        val current = get(progress.targetType, progress.targetId)
        if (current != null && progress.clientUpdatedAt <= current.clientUpdatedAt) return false
        upsert(progress)
        return true
    }

    /** [upsertIfNewer] for a batch (a pull); returns how many rows were stored. */
    @Transaction
    open suspend fun upsertAllIfNewer(rows: List<ProgressEntity>): Int = rows.count { upsertIfNewer(it) }

    /** Records the server's acknowledgement of exactly the write made at [clientUpdatedAt]; later local writes stay unacknowledged. */
    @Query(
        "UPDATE progress SET serverUpdatedAt = :serverUpdatedAt WHERE targetType = :targetType AND targetId = :targetId " +
            "AND clientUpdatedAt = :clientUpdatedAt",
    )
    abstract suspend fun markServerUpdated(
        targetType: String,
        targetId: String,
        clientUpdatedAt: Long,
        serverUpdatedAt: Long,
    ): Int

    @Query("DELETE FROM progress WHERE targetType = :targetType AND targetId = :targetId")
    abstract suspend fun delete(targetType: String, targetId: String)

    @Query("DELETE FROM progress")
    abstract suspend fun deleteAll()
}
