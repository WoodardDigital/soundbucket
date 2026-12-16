package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

// Books and the home screen. Hand-written from packages/api/src/index.ts. Epoch-ms values and durations are Long.

@Serializable
data class PersonRef(val id: String, val name: String)

@Serializable
data class SeriesRef(val id: String, val name: String, val sequence: String? = null)

/** A book's progress as embedded in an item. `updatedAt` is the winning write's client timestamp. */
@Serializable
data class ItemProgress(
    val positionMs: Long,
    val durationMs: Long,
    val isFinished: Boolean = false,
    val updatedAt: Long = 0,
)

/**
 * A bookmark. [deletedAt] and [serverUpdatedAt] only appear on `GET /api/bookmarks?updatedSince` (a set [deletedAt]
 * is a tombstone). Item detail embeds live bookmarks without them.
 */
@Serializable
data class Bookmark(
    val id: String,
    val itemId: String,
    val positionMs: Long,
    val note: String = "",
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    val deletedAt: Long? = null,
    val serverUpdatedAt: Long? = null,
)

/** Rows of the home screen's "continue listening" list: a book or an episode, told apart by `kind`. */
sealed interface ContinueListeningEntry

/** Rows of "recently added": a book or an album. */
sealed interface RecentlyAddedEntry

@Serializable
data class ItemSummary(
    val id: String,
    val libraryId: String,
    val kind: String = "book",
    val title: String,
    val subtitle: String? = null,
    val authors: List<PersonRef> = emptyList(),
    val narrators: List<PersonRef> = emptyList(),
    val series: List<SeriesRef> = emptyList(),
    val durationMs: Long = 0,
    val coverHash: String? = null,
    val addedAt: Long = 0,
    val progress: ItemProgress? = null,
    /** Present on servers that list sermons; used to order messages newest first. */
    val publishYear: Int? = null,
) : ContinueListeningEntry, RecentlyAddedEntry

@Serializable
data class ItemFile(
    val id: String,
    val idx: Int,
    val offsetMs: Long = 0,
    val durationMs: Long = 0,
    val size: Long = 0,
    val mime: String? = null,
    val codec: String? = null,
    val bitrate: Long? = null,
    val downloadPath: String = "",
)

@Serializable
data class Chapter(val idx: Int, val startMs: Long, val endMs: Long, val title: String = "")

/** `GET /api/items/:id`: the summary fields plus files, chapters and the caller's live bookmarks. */
@Serializable
data class ItemDetail(
    val id: String,
    val libraryId: String,
    val kind: String = "book",
    val title: String,
    val subtitle: String? = null,
    val authors: List<PersonRef> = emptyList(),
    val narrators: List<PersonRef> = emptyList(),
    val series: List<SeriesRef> = emptyList(),
    val durationMs: Long = 0,
    val coverHash: String? = null,
    val addedAt: Long = 0,
    val progress: ItemProgress? = null,
    val description: String? = null,
    val publishYear: Int? = null,
    val language: String? = null,
    val isbn: String? = null,
    val asin: String? = null,
    val files: List<ItemFile> = emptyList(),
    val chapters: List<Chapter> = emptyList(),
    val bookmarks: List<Bookmark> = emptyList(),
    val canDownload: Boolean = false,
) {
    fun toSummary() = ItemSummary(
        id, libraryId, kind, title, subtitle, authors, narrators, series, durationMs, coverHash, addedAt, progress,
        publishYear,
    )
}

@Serializable
data class ItemsResponse(val items: List<ItemSummary> = emptyList(), val total: Int = 0)

/** `GET /api/items/:id/bookmarks`. */
@Serializable
data class ItemBookmarksResponse(val bookmarks: List<Bookmark> = emptyList())

/**
 * A home shortcut. [kind] is `book`, `album`, `playlist` or `liked`. For a playlist, [coverAlbumId] is the album
 * whose art it shows (with [coverHash]); both are null when it has no cover the caller can see.
 */
@Serializable
data class ShortcutTile(
    val kind: String,
    val id: String,
    val title: String,
    val coverHash: String? = null,
    val coverAlbumId: String? = null,
)

/** `POST /api/home/hidden-episodes`: take these episodes off Home (1..[MAX_HIDE_BATCH] ids). */
@Serializable
data class HiddenEpisodesRequest(val episodeIds: List<String>)

/** The most episode ids one `POST /api/home/hidden-episodes` takes. */
const val MAX_HIDE_BATCH = 100

internal object ContinueListeningSerializer : SkippingListSerializer<ContinueListeningEntry>(
    discriminator = "kind",
    byValue = mapOf(
        "book" to ItemSummary.serializer(),
        // The server's SermonHomeCard is a SermonSummary plus the kind (series is an object, progress says `played`).
        "sermon" to SermonSummary.serializer(),
        "episode" to EpisodeSummary.serializer(),
    ),
    whenMissing = "book",
)

internal object RecentlyAddedSerializer : SkippingListSerializer<RecentlyAddedEntry>(
    discriminator = "kind",
    byValue = mapOf("book" to ItemSummary.serializer(), "album" to AlbumSummary.serializer()),
    whenMissing = "book",
)

/**
 * `GET /api/home`. Entries with a `kind` this client does not know are dropped. Decode only (the polymorphic lists
 * are never written back).
 */
@Serializable
data class HomeResponse(
    @Serializable(with = ContinueListeningSerializer::class)
    val continueListening: List<ContinueListeningEntry> = emptyList(),
    @Serializable(with = RecentlyAddedSerializer::class)
    val recentlyAdded: List<RecentlyAddedEntry> = emptyList(),
    val shortcuts: List<ShortcutTile> = emptyList(),
    val newEpisodes: List<EpisodeSummary> = emptyList(),
    /** The member's Home from their layout; null from a server that has no customizable Home. */
    @Serializable(with = HomeRowsSerializer::class)
    val rows: List<HomeResolvedRow>? = null,
)
