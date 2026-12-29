package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

// Music (phase 3 and 8). Hand-written from packages/api/src/music.ts.

@Serializable
data class ArtistRef(val id: String, val name: String)

@Serializable
data class GenreRef(val id: String, val name: String)

/** [type] is `album`, `compilation`, `single`, `ep` or `other`. */
@Serializable
data class AlbumSummary(
    val kind: String = "album",
    val id: String,
    val libraryId: String,
    val title: String,
    val albumArtist: ArtistRef,
    val year: Int? = null,
    val type: String = "album",
    val trackCount: Int = 0,
    val durationMs: Long = 0,
    val coverHash: String? = null,
    val addedAt: Long = 0,
) : RecentlyAddedEntry

@Serializable
data class TrackSummary(
    val id: String,
    val albumId: String,
    val albumTitle: String = "",
    val libraryId: String,
    val disc: Int = 1,
    val number: Int? = null,
    val title: String,
    val artists: List<ArtistRef> = emptyList(),
    val albumArtist: ArtistRef,
    val durationMs: Long = 0,
    val size: Long = 0,
    val mime: String = "",
    val coverHash: String? = null,
    val canDownload: Boolean = false,
    val genres: List<GenreRef> = emptyList(),
)

@Serializable
data class AlbumDetail(
    val kind: String = "album",
    val id: String,
    val libraryId: String,
    val title: String,
    val albumArtist: ArtistRef,
    val year: Int? = null,
    val type: String = "album",
    val trackCount: Int = 0,
    val durationMs: Long = 0,
    val coverHash: String? = null,
    val addedAt: Long = 0,
    val discCount: Int = 1,
    val sizeBytes: Long = 0,
    val canDownload: Boolean = false,
    val genres: List<GenreRef> = emptyList(),
    val tracks: List<TrackSummary> = emptyList(),
) {
    fun toSummary() = AlbumSummary(
        kind, id, libraryId, title, albumArtist, year, type, trackCount, durationMs, coverHash, addedAt,
    )
}

@Serializable
data class ArtistSummary(
    val id: String,
    val libraryId: String,
    val name: String,
    val albumCount: Int = 0,
    val trackCount: Int = 0,
    /** The artist's newest visible album with art, and its art hash (the cover cache key). Null, or absent on an older server, for none. */
    val coverAlbumId: String? = null,
    val coverHash: String? = null,
)

@Serializable
data class ArtistDetail(
    val artist: ArtistSummary,
    val albums: List<AlbumSummary> = emptyList(),
    val appearsOn: List<AlbumSummary> = emptyList(),
)

@Serializable
data class GenreSummary(
    val id: String,
    val libraryId: String,
    val name: String,
    val albumCount: Int = 0,
    val trackCount: Int = 0,
)

/** A genre, its albums and one page of its tracks; [total] counts all visible tracks in the genre. */
@Serializable
data class GenreDetail(
    val genre: GenreSummary,
    val albums: List<AlbumSummary> = emptyList(),
    val tracks: List<TrackSummary> = emptyList(),
    val total: Int = 0,
)

/** [kind] is `manual` (absent on older servers), `smart` or `liked` (the Liked Songs system entry). */
@Serializable
data class PlaylistSummary(
    val id: String,
    val name: String,
    val trackCount: Int = 0,
    val durationMs: Long = 0,
    val updatedAt: Long = 0,
    val containsTrack: Boolean? = null,
    val kind: String? = null,
    val coverAlbumId: String? = null,
    val coverHash: String? = null,
)

/** `GET /api/playlists/:id/tag-play`: the songs a tag tap plays for this member (only the ones they can see). */
@Serializable
data class PlaylistTagPlay(val id: String, val name: String, val tracks: List<TrackSummary> = emptyList())

/** Smart-playlist [rules] stay a raw [JsonObject]: A1 only reads them. */
@Serializable
data class PlaylistDetail(
    val id: String,
    val name: String,
    val trackCount: Int = 0,
    val durationMs: Long = 0,
    val updatedAt: Long = 0,
    val containsTrack: Boolean? = null,
    val kind: String? = null,
    val coverAlbumId: String? = null,
    val coverHash: String? = null,
    val createdAt: Long = 0,
    val unavailableCount: Int = 0,
    val unavailableIds: List<String> = emptyList(),
    val rules: JsonObject? = null,
    val contentHash: String? = null,
    /** Owner reads only: members may play this playlist from an NFC tag. Null from a server that has no such setting. */
    val tagPlay: Boolean? = null,
    val tracks: List<TrackSummary> = emptyList(),
    /** Only on a create response: requested tracks that were left out (hidden, unknown or repeated). */
    val skipped: Int = 0,
) {
    fun toSummary() = PlaylistSummary(
        id, name, trackCount, durationMs, updatedAt, containsTrack, kind, coverAlbumId, coverHash,
    )
}

// --- list responses ---

@Serializable
data class AlbumsResponse(val albums: List<AlbumSummary> = emptyList(), val total: Int = 0)

@Serializable
data class ArtistsResponse(val artists: List<ArtistSummary> = emptyList(), val total: Int = 0)

@Serializable
data class TracksResponse(val tracks: List<TrackSummary> = emptyList(), val total: Int = 0)

@Serializable
data class GenresResponse(val genres: List<GenreSummary> = emptyList())

@Serializable
data class PlaylistsResponse(val playlists: List<PlaylistSummary> = emptyList())

@Serializable
data class MusicSearchResponse(
    val albums: List<AlbumSummary> = emptyList(),
    val artists: List<ArtistSummary> = emptyList(),
    val tracks: List<TrackSummary> = emptyList(),
    val playlists: List<PlaylistSummary> = emptyList(),
    val genres: List<GenreSummary> = emptyList(),
)

// --- likes ---

/** `GET /api/likes`. [updatedAt] is null when nothing was ever liked. */
@Serializable
data class LikesResponse(
    val tracks: List<TrackSummary> = emptyList(),
    val total: Int = 0,
    val unavailableCount: Int = 0,
    val updatedAt: Long? = null,
    val durationMs: Long = 0,
)

/** `GET /api/likes/ids`: every liked track id, newest first. */
@Serializable
data class LikeIdsResponse(val ids: List<String> = emptyList(), val updatedAt: Long? = null)

// --- music home ---

/** A "recently played" tile. [kind] is `album`, `playlist`, `liked` or `smart`. */
@Serializable
data class ContextTile(
    val kind: String,
    val id: String,
    val title: String,
    val coverHash: String? = null,
    val coverAlbumId: String? = null,
    val lastPlayedAt: Long = 0,
)

/** One row of `GET /api/music/home`, told apart by [id]. Rows with an unknown id are dropped. */
sealed interface MusicHomeRow {
    val id: String
    val title: String

    @Serializable
    data class Recent(
        override val id: String = "recent",
        override val title: String = "Recently played",
        val items: List<ContextTile> = emptyList(),
    ) : MusicHomeRow

    @Serializable
    data class JumpBack(
        override val id: String = "jump_back",
        override val title: String = "Jump back in",
        val items: List<AlbumSummary> = emptyList(),
    ) : MusicHomeRow

    @Serializable
    data class TopMonth(
        override val id: String = "top_month",
        override val title: String = "Most played this month",
        val items: List<TrackSummary> = emptyList(),
        val playAll: Boolean = true,
    ) : MusicHomeRow

    @Serializable
    data class Added(
        override val id: String = "added",
        override val title: String = "Recently added",
        val items: List<AlbumSummary> = emptyList(),
    ) : MusicHomeRow

    @Serializable
    data class Rediscover(
        override val id: String = "rediscover",
        override val title: String = "Rediscover",
        val items: List<TrackSummary> = emptyList(),
        val playAll: Boolean = true,
    ) : MusicHomeRow
}

internal object MusicHomeRowsSerializer : SkippingListSerializer<MusicHomeRow>(
    discriminator = "id",
    byValue = mapOf(
        "recent" to MusicHomeRow.Recent.serializer(),
        "jump_back" to MusicHomeRow.JumpBack.serializer(),
        "top_month" to MusicHomeRow.TopMonth.serializer(),
        "added" to MusicHomeRow.Added.serializer(),
        "rediscover" to MusicHomeRow.Rediscover.serializer(),
    ),
)

@Serializable
data class MusicHomeResponse(
    @Serializable(with = MusicHomeRowsSerializer::class)
    val rows: List<MusicHomeRow> = emptyList(),
)
