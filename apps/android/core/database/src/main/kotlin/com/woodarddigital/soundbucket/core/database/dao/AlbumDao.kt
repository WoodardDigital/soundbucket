package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.AlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.AlbumSummaryRow
import kotlinx.coroutines.flow.Flow

@Dao
abstract class AlbumDao {
    /** Insert-or-update of the list columns only; cached detail columns survive. */
    @Upsert(entity = AlbumEntity::class)
    abstract suspend fun upsertSummaries(rows: List<AlbumSummaryRow>)

    /** Full-row upsert (the detail columns included). */
    @Upsert
    abstract suspend fun upsertAlbum(album: AlbumEntity)

    @Query("SELECT * FROM albums WHERE id = :id")
    abstract fun observeById(id: String): Flow<AlbumEntity?>

    @Query("SELECT * FROM albums WHERE id = :id")
    abstract suspend fun getById(id: String): AlbumEntity?

    @Query("SELECT * FROM albums WHERE id IN (:ids)")
    abstract fun observeByIds(ids: List<String>): Flow<List<AlbumEntity>>

    @Query(
        """
        SELECT * FROM albums
        WHERE (:libraryId IS NULL OR libraryId = :libraryId)
          AND (:pattern IS NULL OR title LIKE :pattern ESCAPE '\' OR albumArtistName LIKE :pattern ESCAPE '\')
        ORDER BY
          CASE WHEN :sort = 'added' AND :descending = 0 THEN addedAt END ASC,
          CASE WHEN :sort = 'added' AND :descending = 1 THEN addedAt END DESC,
          CASE WHEN :sort = 'title' AND :descending = 0 THEN title END COLLATE NOCASE ASC,
          CASE WHEN :sort = 'title' AND :descending = 1 THEN title END COLLATE NOCASE DESC,
          CASE WHEN :sort = 'artist' AND :descending = 0 THEN albumArtistName END COLLATE NOCASE ASC,
          CASE WHEN :sort = 'artist' AND :descending = 1 THEN albumArtistName END COLLATE NOCASE DESC,
          CASE WHEN :sort = 'year' AND :descending = 0 THEN year END ASC,
          CASE WHEN :sort = 'year' AND :descending = 1 THEN year END DESC,
          title COLLATE NOCASE ASC, id ASC
        LIMIT :limit
        """,
    )
    protected abstract fun observeListRaw(
        libraryId: String?,
        pattern: String?,
        sort: String,
        descending: Boolean,
        limit: Int,
    ): Flow<List<AlbumEntity>>

    /** Albums list: [libraryId] null = all, [query] matches title and album artist, [limit] -1 = no limit. */
    fun observeList(
        libraryId: String? = null,
        query: String? = null,
        sort: AlbumSort = AlbumSort.ADDED,
        descending: Boolean = sort.defaultDescending,
        limit: Int = -1,
    ): Flow<List<AlbumEntity>> = observeListRaw(libraryId, likePattern(query), sort.key, descending, limit)

    @Query("SELECT * FROM albums WHERE albumArtistId = :artistId ORDER BY year DESC, title COLLATE NOCASE")
    abstract fun observeByAlbumArtist(artistId: String): Flow<List<AlbumEntity>>

    /** Albums having a track in [genreId] (`album_genres`), newest first. */
    @Query(
        "SELECT a.* FROM albums a JOIN album_genres g ON g.albumId = a.id WHERE g.genreId = :genreId " +
            "ORDER BY a.addedAt DESC, a.id",
    )
    abstract fun observeByGenre(genreId: String): Flow<List<AlbumEntity>>

    @Query(
        "SELECT * FROM albums WHERE title LIKE :pattern ESCAPE '\\' OR albumArtistName LIKE :pattern ESCAPE '\\' " +
            "ORDER BY title COLLATE NOCASE LIMIT :limit",
    )
    protected abstract suspend fun searchRaw(pattern: String, limit: Int): List<AlbumEntity>

    suspend fun search(query: String, limit: Int = 50): List<AlbumEntity> =
        likePattern(query)?.let { searchRaw(it, limit) }.orEmpty()

    @Query("DELETE FROM albums WHERE id = :id")
    abstract suspend fun delete(id: String)
}
