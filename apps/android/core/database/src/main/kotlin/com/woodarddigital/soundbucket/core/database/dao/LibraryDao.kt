package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.LibraryEntity
import kotlinx.coroutines.flow.Flow

@Dao
abstract class LibraryDao {
    @Query("SELECT * FROM libraries ORDER BY position, name COLLATE NOCASE")
    abstract fun observeAll(): Flow<List<LibraryEntity>>

    @Query("SELECT * FROM libraries WHERE kind = :kind ORDER BY position, name COLLATE NOCASE")
    abstract fun observeByKind(kind: String): Flow<List<LibraryEntity>>

    @Query("SELECT * FROM libraries WHERE id = :id")
    abstract fun observeById(id: String): Flow<LibraryEntity?>

    @Query("SELECT * FROM libraries ORDER BY position, name COLLATE NOCASE")
    abstract suspend fun getAll(): List<LibraryEntity>

    @Upsert
    abstract suspend fun upsertAll(libraries: List<LibraryEntity>)

    @Query("DELETE FROM libraries")
    abstract suspend fun deleteAll()

    @Query("DELETE FROM libraries WHERE id NOT IN (:keepIds)")
    protected abstract suspend fun deleteNotIn(keepIds: List<String>)

    /** Makes the table equal to [libraries]; each row's `position` is set from the list order. */
    @Transaction
    open suspend fun replaceAll(libraries: List<LibraryEntity>) {
        if (libraries.isEmpty()) {
            deleteAll()
            return
        }
        deleteNotIn(libraries.map { it.id })
        upsertAll(libraries.mapIndexed { i, l -> l.copy(position = i) })
    }
}
