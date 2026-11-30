package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.CacheMetaEntity
import com.woodarddigital.soundbucket.core.database.entity.HomeRowEntity
import com.woodarddigital.soundbucket.core.database.entity.SyncStateEntity
import kotlinx.coroutines.flow.Flow

@Dao
abstract class HomeRowDao {
    @Query("SELECT * FROM home_rows WHERE `key` = :key")
    abstract fun observe(key: String): Flow<HomeRowEntity?>

    @Query("SELECT * FROM home_rows WHERE `key` = :key")
    abstract suspend fun get(key: String): HomeRowEntity?

    @Upsert
    abstract suspend fun upsert(row: HomeRowEntity)

    @Upsert
    abstract suspend fun upsertAll(rows: List<HomeRowEntity>)

    @Query("DELETE FROM home_rows WHERE `key` = :key")
    abstract suspend fun delete(key: String)

    @Query("DELETE FROM home_rows WHERE `key` LIKE :prefix || '%' ESCAPE '\\'")
    protected abstract suspend fun deleteByPrefixRaw(prefix: String)

    /** Removes every row whose key starts with [prefix] (e.g. `home:`). */
    suspend fun deleteByPrefix(prefix: String) = deleteByPrefixRaw(escapeLike(prefix))

    @Query("DELETE FROM home_rows")
    abstract suspend fun deleteAll()
}

@Dao
abstract class CacheMetaDao {
    @Query("SELECT * FROM cache_meta WHERE `key` = :key")
    abstract suspend fun get(key: String): CacheMetaEntity?

    @Query("SELECT * FROM cache_meta WHERE `key` = :key")
    abstract fun observe(key: String): Flow<CacheMetaEntity?>

    @Query("SELECT fetchedAt FROM cache_meta WHERE `key` = :key")
    abstract suspend fun fetchedAt(key: String): Long?

    @Upsert
    abstract suspend fun upsert(meta: CacheMetaEntity)

    /** Marks [key] fetched at [fetchedAt] with an optional server [total]. */
    suspend fun touch(key: String, fetchedAt: Long, total: Int? = null) = upsert(CacheMetaEntity(key, fetchedAt, total))

    @Query("DELETE FROM cache_meta WHERE `key` = :key")
    abstract suspend fun delete(key: String)

    @Query("DELETE FROM cache_meta WHERE `key` LIKE :prefix || '%' ESCAPE '\\'")
    protected abstract suspend fun deleteByPrefixRaw(prefix: String)

    /** Invalidates every key that starts with [prefix] (e.g. `books:list:`). */
    suspend fun deleteByPrefix(prefix: String) = deleteByPrefixRaw(escapeLike(prefix))

    @Query("DELETE FROM cache_meta")
    abstract suspend fun deleteAll()
}

@Dao
abstract class SyncStateDao {
    @Query("SELECT value FROM sync_state WHERE `key` = :key")
    abstract suspend fun get(key: String): String?

    @Query("SELECT value FROM sync_state WHERE `key` = :key")
    abstract fun observe(key: String): Flow<String?>

    @Upsert
    protected abstract suspend fun upsert(state: SyncStateEntity)

    suspend fun set(key: String, value: String) = upsert(SyncStateEntity(key, value))

    suspend fun getLong(key: String): Long? = get(key)?.toLongOrNull()

    suspend fun setLong(key: String, value: Long) = set(key, value.toString())

    @Query("DELETE FROM sync_state WHERE `key` = :key")
    abstract suspend fun delete(key: String)

    @Query("DELETE FROM sync_state")
    abstract suspend fun deleteAll()
}

private fun escapeLike(text: String): String =
    text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
