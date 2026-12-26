package com.woodarddigital.soundbucket.core.database.entity

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey
import com.woodarddigital.soundbucket.core.database.sortKey

/**
 * An album. Detail columns (`discCount`, `sizeBytes`, `canDownload`, `genresJson`, `detailFetchedAt`) stay null until
 * `GET /api/albums/:id` was cached.
 */
@Entity(
    tableName = "albums",
    indices = [Index("libraryId"), Index("addedAt"), Index("year"), Index("titleKey"), Index("artistKey")],
)
data class AlbumEntity(
    @PrimaryKey val id: String,
    val libraryId: String,
    val title: String,
    val albumArtistId: String,
    val albumArtistName: String,
    val year: Int?,
    /** `album`, `compilation`, `single`, `ep` or `other`. */
    val type: String,
    val trackCount: Int,
    val durationMs: Long,
    val coverHash: String?,
    val addedAt: Long,
    val discCount: Int? = null,
    val sizeBytes: Long? = null,
    val canDownload: Boolean? = null,
    val genresJson: String? = null,
    val detailFetchedAt: Long? = null,
    /** Sort keys (schema 8): see [sortKey]. Derived from the text above; never set them by hand. */
    @ColumnInfo(defaultValue = "''") val titleKey: String = sortKey(title),
    @ColumnInfo(defaultValue = "''") val artistKey: String = sortKey(albumArtistName),
)

data class AlbumSummaryRow(
    val id: String,
    val libraryId: String,
    val title: String,
    val albumArtistId: String,
    val albumArtistName: String,
    val year: Int?,
    val type: String,
    val trackCount: Int,
    val durationMs: Long,
    val coverHash: String?,
    val addedAt: Long,
    val titleKey: String = sortKey(title),
    val artistKey: String = sortKey(albumArtistName),
)

@Entity(tableName = "artists", indices = [Index("libraryId"), Index("name")])
data class ArtistEntity(
    @PrimaryKey val id: String,
    val libraryId: String,
    val name: String,
    val albumCount: Int,
    val trackCount: Int,
    /** Added in schema 4: the album whose cover stands in for the artist, and that cover's hash. */
    @ColumnInfo(defaultValue = "NULL") val coverAlbumId: String? = null,
    @ColumnInfo(defaultValue = "NULL") val coverHash: String? = null,
)

/** Links an artist to an album: `role` is [ROLE_ALBUM] (the artist's own) or [ROLE_APPEARS_ON]. */
@Entity(
    tableName = "artist_albums",
    primaryKeys = ["artistId", "albumId"],
    indices = [Index("albumId")],
)
data class ArtistAlbumEntity(
    val artistId: String,
    val albumId: String,
    val role: String,
) {
    companion object {
        const val ROLE_ALBUM = "album"
        const val ROLE_APPEARS_ON = "appearsOn"
    }
}

/**
 * A track. `artistsJson` is the track artists as JSON text, `artistsText` their names joined with ", " (sorting and
 * search). `genresJson` keeps tag order. No foreign key to albums: a track can arrive from search before its album.
 */
@Entity(
    tableName = "tracks",
    indices = [
        Index("albumId", "disc", "number"),
        Index("libraryId"),
        Index("titleKey"),
        Index("artistKey"),
        Index("albumKey"),
    ],
)
data class TrackEntity(
    @PrimaryKey val id: String,
    val albumId: String,
    val albumTitle: String,
    val libraryId: String,
    val disc: Int,
    val number: Int?,
    val title: String,
    val artistsJson: String,
    val artistsText: String,
    val albumArtistId: String,
    val albumArtistName: String,
    val durationMs: Long,
    val size: Long,
    val mime: String,
    val coverHash: String?,
    val canDownload: Boolean,
    val genresJson: String = "[]",
    /** Sort keys (schema 8): see [sortKey]. Derived from the text above; never set them by hand. */
    @ColumnInfo(defaultValue = "''") val titleKey: String = sortKey(title),
    @ColumnInfo(defaultValue = "''") val artistKey: String = sortKey(artistsText),
    @ColumnInfo(defaultValue = "''") val albumKey: String = sortKey(albumTitle),
)

@Entity(tableName = "genres", indices = [Index("libraryId")])
data class GenreEntity(
    @PrimaryKey val id: String,
    val libraryId: String,
    val name: String,
    val albumCount: Int,
    val trackCount: Int,
)

/** `position` keeps the server's play order for the genre's track list. */
@Entity(tableName = "track_genres", primaryKeys = ["genreId", "trackId"], indices = [Index("trackId")])
data class TrackGenreEntity(val genreId: String, val trackId: String, val position: Int)

@Entity(tableName = "album_genres", primaryKeys = ["genreId", "albumId"], indices = [Index("albumId")])
data class AlbumGenreEntity(val genreId: String, val albumId: String)

/**
 * A playlist. `kind` is `manual`, `smart` or `liked`. Detail columns stay null until `GET /api/playlists/:id` was
 * cached. `rulesJson` is the smart rules as received.
 */
@Entity(tableName = "playlists", indices = [Index("kind")])
data class PlaylistEntity(
    @PrimaryKey val id: String,
    val name: String,
    val trackCount: Int,
    val durationMs: Long,
    val updatedAt: Long,
    @ColumnInfo(defaultValue = "manual") val kind: String = "manual",
    val coverAlbumId: String? = null,
    val coverHash: String? = null,
    val createdAt: Long? = null,
    val unavailableCount: Int? = null,
    val unavailableIdsJson: String? = null,
    val rulesJson: String? = null,
    val contentHash: String? = null,
    val detailFetchedAt: Long? = null,
)

data class PlaylistSummaryRow(
    val id: String,
    val name: String,
    val trackCount: Int,
    val durationMs: Long,
    val updatedAt: Long,
    val kind: String,
    val coverAlbumId: String?,
    val coverHash: String?,
)

/** One slot of a playlist. No foreign key to tracks: a playlist can name a track that is not cached (or unavailable). */
@Entity(
    tableName = "playlist_tracks",
    primaryKeys = ["playlistId", "position"],
    foreignKeys = [ForeignKey(PlaylistEntity::class, ["id"], ["playlistId"], onDelete = ForeignKey.CASCADE)],
    indices = [Index("trackId")],
)
data class PlaylistTrackEntity(val playlistId: String, val position: Int, val trackId: String)

/**
 * A playlist made offline (`local-...`) and the id the server gave it. Kept after the create was sent so a screen or a
 * write that still holds the local id reaches the real playlist.
 */
@Entity(tableName = "playlist_aliases", indices = [Index("serverId")])
data class PlaylistAliasEntity(
    @PrimaryKey val localId: String,
    val serverId: String,
    val createdAt: Long,
)

/** A liked track. `position` ascending is newest first. */
@Entity(tableName = "liked_track_ids", indices = [Index("position")])
data class LikedTrackEntity(
    @PrimaryKey val trackId: String,
    val position: Int,
)
