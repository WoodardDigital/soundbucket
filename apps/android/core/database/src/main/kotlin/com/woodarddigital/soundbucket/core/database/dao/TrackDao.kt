package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.RawQuery
import androidx.room.Transaction
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.AlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.TrackEntity
import androidx.sqlite.db.SimpleSQLiteQuery
import androidx.sqlite.db.SupportSQLiteQuery
import kotlinx.coroutines.flow.Flow

@Dao
abstract class TrackDao {
    @Upsert
    abstract suspend fun upsertAll(tracks: List<TrackEntity>)

    @Query("SELECT * FROM tracks WHERE id = :id")
    abstract fun observeById(id: String): Flow<TrackEntity?>

    @Query("SELECT * FROM tracks WHERE id = :id")
    abstract suspend fun getById(id: String): TrackEntity?

    /** Rows come back in no particular order; callers map by id. Keep lists under ~30000 ids (SQLite variable limit). */
    @Query("SELECT * FROM tracks WHERE id IN (:ids)")
    abstract suspend fun getByIds(ids: List<String>): List<TrackEntity>

    @Query("SELECT * FROM tracks WHERE id IN (:ids)")
    abstract fun observeByIds(ids: List<String>): Flow<List<TrackEntity>>

    @RawQuery(observedEntities = [TrackEntity::class, AlbumEntity::class])
    protected abstract fun observeListRaw(query: SupportSQLiteQuery): Flow<List<TrackEntity>>

    /** Songs list. `ADDED` sorts by the album's `addedAt` (tracks have none of their own); [limit] -1 = no limit. */
    fun observeList(
        libraryId: String? = null,
        query: String? = null,
        sort: TrackSort = TrackSort.TITLE,
        descending: Boolean = sort.defaultDescending,
        limit: Int = -1,
    ): Flow<List<TrackEntity>> = observeListRaw(listQuery(libraryId, likePattern(query), sort, descending, limit))

    internal companion object {
        /**
         * One `ORDER BY` per sort on a stored key (schema 8), so the key's index serves the sort (ties are put in order
         * within each key only). `ADDED` still joins the album and sorts in full: tracks store no date of their own.
         */
        fun listQuery(libraryId: String?, pattern: String?, sort: TrackSort, descending: Boolean, limit: Int): SupportSQLiteQuery {
            val dir = if (descending) "DESC" else "ASC"
            val first = when (sort) {
                TrackSort.TITLE -> "t.titleKey"
                TrackSort.ARTIST -> "t.artistKey"
                TrackSort.ALBUM -> "t.albumKey"
                TrackSort.ADDED -> "COALESCE(a.addedAt, 0)"
            }
            val join = if (sort == TrackSort.ADDED) "LEFT JOIN albums a ON a.id = t.albumId " else ""
            return SimpleSQLiteQuery(
                "SELECT t.* FROM tracks t $join" +
                    "WHERE (?1 IS NULL OR t.libraryId = ?1) " +
                    "AND (?2 IS NULL OR t.title LIKE ?2 ESCAPE '\\' OR t.artistsText LIKE ?2 ESCAPE '\\' OR t.albumTitle LIKE ?2 ESCAPE '\\') " +
                    "ORDER BY $first $dir, t.albumKey, t.disc, COALESCE(t.number, 0), t.titleKey, t.id LIMIT ?3",
                arrayOf<Any?>(libraryId, pattern, limit),
            )
        }
    }

    /** An album's tracks by disc then number (tracks without a number last, then by title). */
    @Query(
        "SELECT * FROM tracks WHERE albumId = :albumId " +
            "ORDER BY disc, CASE WHEN number IS NULL THEN 1 ELSE 0 END, number, title COLLATE NOCASE, id",
    )
    abstract fun observeByAlbum(albumId: String): Flow<List<TrackEntity>>

    @Query(
        "SELECT * FROM tracks WHERE albumId = :albumId " +
            "ORDER BY disc, CASE WHEN number IS NULL THEN 1 ELSE 0 END, number, title COLLATE NOCASE, id",
    )
    abstract suspend fun getByAlbum(albumId: String): List<TrackEntity>

    /** A genre's tracks in the server's play order (`track_genres.position`), [limit] -1 = no limit. */
    @Query(
        "SELECT t.* FROM track_genres g JOIN tracks t ON t.id = g.trackId WHERE g.genreId = :genreId " +
            "ORDER BY g.position, t.id LIMIT :limit",
    )
    abstract fun observeByGenre(genreId: String, limit: Int = -1): Flow<List<TrackEntity>>

    @Query(
        "SELECT * FROM tracks WHERE title LIKE :pattern ESCAPE '\\' OR artistsText LIKE :pattern ESCAPE '\\' " +
            "OR albumTitle LIKE :pattern ESCAPE '\\' ORDER BY title COLLATE NOCASE LIMIT :limit",
    )
    protected abstract suspend fun searchRaw(pattern: String, limit: Int): List<TrackEntity>

    suspend fun search(query: String, limit: Int = 50): List<TrackEntity> =
        likePattern(query)?.let { searchRaw(it, limit) }.orEmpty()

    @Query("DELETE FROM tracks WHERE albumId = :albumId AND id NOT IN (:keepIds)")
    protected abstract suspend fun deleteAlbumTracksNotIn(albumId: String, keepIds: List<String>)

    @Query("DELETE FROM tracks WHERE albumId = :albumId")
    protected abstract suspend fun deleteAlbumTracks(albumId: String)

    /** Makes the cached tracks of [albumId] equal to [tracks] (an album detail response). */
    @Transaction
    open suspend fun replaceAlbumTracks(albumId: String, tracks: List<TrackEntity>) {
        if (tracks.isEmpty()) deleteAlbumTracks(albumId) else deleteAlbumTracksNotIn(albumId, tracks.map { it.id })
        upsertAll(tracks)
    }
}
