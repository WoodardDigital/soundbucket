package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.RawQuery
import androidx.room.Transaction
import com.woodarddigital.soundbucket.core.database.entity.LikedTrackEntity
import com.woodarddigital.soundbucket.core.database.entity.TrackEntity
import androidx.sqlite.db.SimpleSQLiteQuery
import androidx.sqlite.db.SupportSQLiteQuery
import kotlinx.coroutines.flow.Flow

@Dao
abstract class LikesDao {
    /** Liked track ids, newest first. */
    @Query("SELECT trackId FROM liked_track_ids ORDER BY position, trackId")
    abstract fun observeIds(): Flow<List<String>>

    @Query("SELECT trackId FROM liked_track_ids ORDER BY position, trackId")
    abstract suspend fun getIds(): List<String>

    @Query("SELECT COUNT(*) FROM liked_track_ids")
    abstract fun observeCount(): Flow<Int>

    @Query("SELECT EXISTS(SELECT 1 FROM liked_track_ids WHERE trackId = :trackId)")
    abstract fun observeIsLiked(trackId: String): Flow<Boolean>

    @Query("SELECT EXISTS(SELECT 1 FROM liked_track_ids WHERE trackId = :trackId)")
    abstract suspend fun isLiked(trackId: String): Boolean

    /** Liked ids whose track row is not cached yet; the data layer fetches those. */
    @Query("SELECT trackId FROM liked_track_ids WHERE trackId NOT IN (SELECT id FROM tracks) ORDER BY position")
    abstract suspend fun getUncachedIds(): List<String>

    @RawQuery(observedEntities = [LikedTrackEntity::class, TrackEntity::class])
    protected abstract fun observeTracksRaw(query: SupportSQLiteQuery): Flow<List<TrackEntity>>

    /** Liked tracks joined to cached track rows; default is newest like first. */
    fun observeTracks(sort: LikedSort = LikedSort.LIKED, descending: Boolean = sort.defaultDescending): Flow<List<TrackEntity>> =
        observeTracksRaw(tracksQuery(sort, descending))

    internal companion object {
        /**
         * One `ORDER BY` per sort on the stored track keys (schema 8) instead of `CASE ... COLLATE NOCASE`. Position 0 is
         * the newest like, so "liked, descending" is position ascending. Ties: position, then id, as before.
         */
        fun tracksQuery(sort: LikedSort, descending: Boolean): SupportSQLiteQuery {
            val dir = if (descending) "DESC" else "ASC"
            val order = when (sort) {
                LikedSort.LIKED -> if (descending) "l.position ASC, t.id" else "l.position DESC, t.id"
                LikedSort.TITLE -> "t.titleKey $dir, l.position, t.id"
                LikedSort.ARTIST -> "t.artistKey $dir, l.position, t.id"
                LikedSort.ALBUM -> "t.albumKey $dir, l.position, t.id"
            }
            return SimpleSQLiteQuery("SELECT t.* FROM liked_track_ids l JOIN tracks t ON t.id = l.trackId ORDER BY $order")
        }
    }

    @Query("SELECT COALESCE(MIN(position), 0) - 1 FROM liked_track_ids")
    protected abstract suspend fun newestPosition(): Int

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    protected abstract suspend fun insertAll(rows: List<LikedTrackEntity>)

    @Query("DELETE FROM liked_track_ids")
    protected abstract suspend fun deleteAll()

    @Query("DELETE FROM liked_track_ids WHERE trackId IN (:trackIds)")
    abstract suspend fun unlike(trackIds: List<String>)

    suspend fun unlike(trackId: String) = unlike(listOf(trackId))

    /** Likes locally, newest first. Ids already liked keep their place. */
    @Transaction
    open suspend fun like(trackIds: List<String>) {
        var pos = newestPosition()
        // The first id of the list ends up newest (lowest position).
        val rows = trackIds.distinct().asReversed().map { LikedTrackEntity(it, pos--) }
        insertAll(rows)
    }

    suspend fun like(trackId: String) = like(listOf(trackId))

    /** Replaces everything with the server's list ([newestFirst] as `GET /api/likes/ids` returns it). */
    @Transaction
    open suspend fun replaceAll(newestFirst: List<String>) {
        deleteAll()
        insertAll(newestFirst.distinct().mapIndexed { i, id -> LikedTrackEntity(id, i) })
    }
}
