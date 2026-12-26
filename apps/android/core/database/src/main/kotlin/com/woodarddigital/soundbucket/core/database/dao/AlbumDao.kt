package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.RawQuery
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.AlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.AlbumSummaryRow
import androidx.sqlite.db.SimpleSQLiteQuery
import androidx.sqlite.db.SupportSQLiteQuery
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

    @RawQuery(observedEntities = [AlbumEntity::class])
    protected abstract fun observeListRaw(query: SupportSQLiteQuery): Flow<List<AlbumEntity>>

    /** Albums list: [libraryId] null = all, [query] matches title and album artist, [limit] -1 = no limit. */
    fun observeList(
        libraryId: String? = null,
        query: String? = null,
        sort: AlbumSort = AlbumSort.ADDED,
        descending: Boolean = sort.defaultDescending,
        limit: Int = -1,
    ): Flow<List<AlbumEntity>> = observeListRaw(listQuery(libraryId, likePattern(query), sort, descending, limit))

    internal companion object {
        /**
         * One `ORDER BY` per sort on a stored key (schema 8), so the sort column's index serves it; the old single query
         * picked the sort with `CASE`, which no index can serve. The order is the same: the sort, then title, then id.
         */
        fun listQuery(libraryId: String?, pattern: String?, sort: AlbumSort, descending: Boolean, limit: Int): SupportSQLiteQuery {
            val dir = if (descending) "DESC" else "ASC"
            val order = when (sort) {
                AlbumSort.ADDED -> "addedAt $dir, titleKey, id"
                AlbumSort.TITLE -> "titleKey $dir, id"
                AlbumSort.ARTIST -> "artistKey $dir, titleKey, id"
                AlbumSort.YEAR -> "year $dir, titleKey, id"
            }
            return SimpleSQLiteQuery(
                "SELECT * FROM albums WHERE (?1 IS NULL OR libraryId = ?1) " +
                    "AND (?2 IS NULL OR title LIKE ?2 ESCAPE '\\' OR albumArtistName LIKE ?2 ESCAPE '\\') " +
                    "ORDER BY $order LIMIT ?3",
                arrayOf<Any?>(libraryId, pattern, limit),
            )
        }
    }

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
