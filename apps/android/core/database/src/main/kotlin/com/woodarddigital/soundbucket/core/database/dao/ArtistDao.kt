package com.woodarddigital.soundbucket.core.database.dao

import androidx.room.Dao
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert
import com.woodarddigital.soundbucket.core.database.entity.AlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.ArtistAlbumEntity
import com.woodarddigital.soundbucket.core.database.entity.ArtistEntity
import kotlinx.coroutines.flow.Flow

@Dao
abstract class ArtistDao {
    @Upsert
    abstract suspend fun upsertAll(artists: List<ArtistEntity>)

    @Query("SELECT * FROM artists WHERE id = :id")
    abstract fun observeById(id: String): Flow<ArtistEntity?>

    @Query("SELECT * FROM artists WHERE id = :id")
    abstract suspend fun getById(id: String): ArtistEntity?

    @Query(
        """
        SELECT * FROM artists
        WHERE (:libraryId IS NULL OR libraryId = :libraryId)
          AND (:pattern IS NULL OR name LIKE :pattern ESCAPE '\')
        ORDER BY name COLLATE NOCASE ASC, id ASC
        LIMIT :limit
        """,
    )
    protected abstract fun observeByNameRaw(libraryId: String?, pattern: String?, limit: Int): Flow<List<ArtistEntity>>

    /** Artists by name; [libraryId] null = all, [limit] -1 = no limit. */
    fun observeByName(libraryId: String? = null, query: String? = null, limit: Int = -1): Flow<List<ArtistEntity>> =
        observeByNameRaw(libraryId, likePattern(query), limit)

    @Query("SELECT * FROM artists WHERE name LIKE :pattern ESCAPE '\\' ORDER BY name COLLATE NOCASE LIMIT :limit")
    protected abstract suspend fun searchRaw(pattern: String, limit: Int): List<ArtistEntity>

    suspend fun search(query: String, limit: Int = 50): List<ArtistEntity> =
        likePattern(query)?.let { searchRaw(it, limit) }.orEmpty()

    // --- artist -> albums ---

    /** The artist's albums for [role] ([ArtistAlbumEntity.ROLE_ALBUM] or [ArtistAlbumEntity.ROLE_APPEARS_ON]), newest year first. */
    @Query(
        "SELECT a.* FROM artist_albums l JOIN albums a ON a.id = l.albumId WHERE l.artistId = :artistId AND l.role = :role " +
            "ORDER BY a.year DESC, a.title COLLATE NOCASE, a.id",
    )
    abstract fun observeAlbums(artistId: String, role: String = ArtistAlbumEntity.ROLE_ALBUM): Flow<List<AlbumEntity>>

    @Query("DELETE FROM artist_albums WHERE artistId = :artistId")
    protected abstract suspend fun deleteLinks(artistId: String)

    @Upsert
    protected abstract suspend fun upsertLinks(links: List<ArtistAlbumEntity>)

    /** Replaces the artist's album links (`albums` and `appearsOn` of `GET /api/artists/:id`). */
    @Transaction
    open suspend fun replaceAlbumLinks(artistId: String, albumIds: List<String>, appearsOnIds: List<String>) {
        deleteLinks(artistId)
        upsertLinks(
            albumIds.map { ArtistAlbumEntity(artistId, it, ArtistAlbumEntity.ROLE_ALBUM) } +
                appearsOnIds.filterNot { it in albumIds }
                    .map { ArtistAlbumEntity(artistId, it, ArtistAlbumEntity.ROLE_APPEARS_ON) },
        )
    }
}
