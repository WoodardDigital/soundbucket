package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.AlbumGenreEntity
import com.woodarddigital.soundbucket.core.database.entity.GenreEntity
import com.woodarddigital.soundbucket.core.database.entity.TrackGenreEntity
import kotlinx.coroutines.flow.Flow

@Dao
abstract class GenreDao {
    @Upsert
    abstract suspend fun upsertAll(genres: List<GenreEntity>)

    /** Genres by name; [libraryId] null = all libraries. */
    @Query(
        "SELECT * FROM genres WHERE (:libraryId IS NULL OR libraryId = :libraryId) ORDER BY name COLLATE NOCASE, id",
    )
    abstract fun observeByLibrary(libraryId: String?): Flow<List<GenreEntity>>

    @Query("SELECT * FROM genres WHERE id = :id")
    abstract fun observeById(id: String): Flow<GenreEntity?>

    @Query("SELECT * FROM genres WHERE name LIKE :pattern ESCAPE '\\' ORDER BY name COLLATE NOCASE LIMIT :limit")
    protected abstract suspend fun searchRaw(pattern: String, limit: Int): List<GenreEntity>

    suspend fun search(query: String, limit: Int = 50): List<GenreEntity> =
        likePattern(query)?.let { searchRaw(it, limit) }.orEmpty()

    @Query("SELECT genreId FROM track_genres WHERE trackId = :trackId ORDER BY position")
    abstract suspend fun genreIdsOfTrack(trackId: String): List<String>

    @Query("DELETE FROM track_genres WHERE genreId = :genreId")
    protected abstract suspend fun deleteTrackLinks(genreId: String)

    @Query("DELETE FROM album_genres WHERE genreId = :genreId")
    protected abstract suspend fun deleteAlbumLinks(genreId: String)

    @Upsert
    protected abstract suspend fun upsertTrackLinks(links: List<TrackGenreEntity>)

    @Upsert
    protected abstract suspend fun upsertAlbumLinks(links: List<AlbumGenreEntity>)

    @Query("DELETE FROM album_genres WHERE albumId = :albumId")
    protected abstract suspend fun deleteGenreLinksOfAlbum(albumId: String)

    /**
     * Stores a genre detail: the genre row, its album links and the tracks of the cached slice. [trackIds] are the
     * server's order for [firstPosition] onward; use [firstPosition] = the page offset when paging. Links outside the
     * slice are left alone, so call with offset 0 to restart the list.
     */
    @Transaction
    open suspend fun replaceGenreDetail(
        genre: GenreEntity,
        albumIds: List<String>,
        trackIds: List<String>,
        firstPosition: Int = 0,
    ) {
        upsertAll(listOf(genre))
        deleteAlbumLinks(genre.id)
        upsertAlbumLinks(albumIds.map { AlbumGenreEntity(genre.id, it) })
        if (firstPosition == 0) deleteTrackLinks(genre.id)
        upsertTrackLinks(trackIds.mapIndexed { i, id -> TrackGenreEntity(genre.id, id, firstPosition + i) })
    }

    /** Sets the genre links of one album (from an album detail's genres). */
    @Transaction
    open suspend fun replaceAlbumGenres(albumId: String, genreIds: List<String>) {
        deleteGenreLinksOfAlbum(albumId)
        upsertAlbumLinks(genreIds.map { AlbumGenreEntity(it, albumId) })
    }
}
