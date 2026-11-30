package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.TrackEntity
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

    @Query(
        """
        SELECT t.* FROM tracks t LEFT JOIN albums a ON a.id = t.albumId
        WHERE (:libraryId IS NULL OR t.libraryId = :libraryId)
          AND (:pattern IS NULL OR t.title LIKE :pattern ESCAPE '\' OR t.artistsText LIKE :pattern ESCAPE '\'
               OR t.albumTitle LIKE :pattern ESCAPE '\')
        ORDER BY
          CASE WHEN :sort = 'title' AND :descending = 0 THEN t.title END COLLATE NOCASE ASC,
          CASE WHEN :sort = 'title' AND :descending = 1 THEN t.title END COLLATE NOCASE DESC,
          CASE WHEN :sort = 'artist' AND :descending = 0 THEN t.artistsText END COLLATE NOCASE ASC,
          CASE WHEN :sort = 'artist' AND :descending = 1 THEN t.artistsText END COLLATE NOCASE DESC,
          CASE WHEN :sort = 'album' AND :descending = 0 THEN t.albumTitle END COLLATE NOCASE ASC,
          CASE WHEN :sort = 'album' AND :descending = 1 THEN t.albumTitle END COLLATE NOCASE DESC,
          CASE WHEN :sort = 'added' AND :descending = 0 THEN COALESCE(a.addedAt, 0) END ASC,
          CASE WHEN :sort = 'added' AND :descending = 1 THEN COALESCE(a.addedAt, 0) END DESC,
          t.albumTitle COLLATE NOCASE ASC, t.disc ASC, COALESCE(t.number, 0) ASC, t.title COLLATE NOCASE ASC, t.id ASC
        LIMIT :limit
        """,
    )
    protected abstract fun observeListRaw(
        libraryId: String?,
        pattern: String?,
        sort: String,
        descending: Boolean,
        limit: Int,
    ): Flow<List<TrackEntity>>

    /** Songs list. `ADDED` sorts by the album's `addedAt` (tracks have none of their own); [limit] -1 = no limit. */
    fun observeList(
        libraryId: String? = null,
        query: String? = null,
        sort: TrackSort = TrackSort.TITLE,
        descending: Boolean = sort.defaultDescending,
        limit: Int = -1,
    ): Flow<List<TrackEntity>> = observeListRaw(libraryId, likePattern(query), sort.key, descending, limit)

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
