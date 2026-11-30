package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.BookmarkEntity
import kotlinx.coroutines.flow.Flow

@Dao
abstract class BookmarkDao {
    /** Live bookmarks of a book (tombstones excluded) by position then creation time. */
    @Query(
        "SELECT * FROM bookmarks WHERE itemId = :itemId AND deletedAt IS NULL ORDER BY positionMs, createdAt, id",
    )
    abstract fun observeForItem(itemId: String): Flow<List<BookmarkEntity>>

    @Query("SELECT * FROM bookmarks WHERE id = :id")
    abstract suspend fun get(id: String): BookmarkEntity?

    /** Every row of a book including tombstones (sync and tests). */
    @Query("SELECT * FROM bookmarks WHERE itemId = :itemId ORDER BY positionMs, createdAt, id")
    abstract suspend fun getAllForItem(itemId: String): List<BookmarkEntity>

    @Upsert
    protected abstract suspend fun upsert(bookmark: BookmarkEntity)

    /**
     * Last-write-wins with ties going to the incoming row: stores [bookmark] when it is at least as new
     * (`updatedAt >=`) as the stored row. A tombstone ([BookmarkEntity.deletedAt] set) competes like any other write, so
     * an older upsert cannot revive a deleted bookmark and a newer one can. Returns whether it was stored.
     */
    @Transaction
    open suspend fun upsertIfNotOlder(bookmark: BookmarkEntity): Boolean {
        val current = get(bookmark.id)
        if (current != null && bookmark.updatedAt < current.updatedAt) return false
        upsert(bookmark)
        return true
    }

    /** [upsertIfNotOlder] for a batch (a pull); returns how many rows were stored. */
    @Transaction
    open suspend fun upsertAllIfNotOlder(bookmarks: List<BookmarkEntity>): Int = bookmarks.count { upsertIfNotOlder(it) }

    /**
     * Tombstones bookmark [id] at [at] unless the stored row is newer. Returns false when the bookmark is unknown
     * (the delete is then only an outbox entry) or newer.
     */
    @Transaction
    open suspend fun markDeleted(id: String, at: Long): Boolean {
        val current = get(id) ?: return false
        return upsertIfNotOlder(current.copy(updatedAt = at, deletedAt = at))
    }

    /** Drops a tombstone once the server confirmed the delete. */
    @Query("DELETE FROM bookmarks WHERE id = :id AND deletedAt IS NOT NULL")
    abstract suspend fun purgeTombstone(id: String): Int

    @Query("DELETE FROM bookmarks WHERE id = :id")
    abstract suspend fun hardDelete(id: String)

    @Query("DELETE FROM bookmarks")
    abstract suspend fun deleteAll()
}
