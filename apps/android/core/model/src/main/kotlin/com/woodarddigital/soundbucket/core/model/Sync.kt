package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonClassDiscriminator
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonTransformingSerializer
import kotlinx.serialization.json.jsonArray

// Progress, bookmarks and the batch sync (`POST /api/sync`). Last write wins on `clientUpdatedAt`.

/** `book` or `episode`. */
object TargetType {
    const val BOOK = "book"
    const val EPISODE = "episode"
}

/**
 * A listening position. [serverUpdatedAt] is the server write time (S1); older servers omit it, and a client then
 * falls back to its own watermark.
 */
@Serializable
data class ProgressRow(
    val targetType: String = TargetType.BOOK,
    val targetId: String,
    val positionMs: Long,
    val durationMs: Long = 0,
    val isFinished: Boolean = false,
    val finishedAt: Long? = null,
    val clientUpdatedAt: Long = 0,
    val serverUpdatedAt: Long? = null,
)

/** `GET /api/progress?updatedSince`. */
@Serializable
data class ProgressListResponse(val progress: List<ProgressRow> = emptyList())

/**
 * `GET /api/bookmarks?updatedSince` (S2) and `GET /api/items/:id/bookmarks` share this shape. Pulled rows carry
 * [Bookmark.deletedAt] (tombstones) and [Bookmark.serverUpdatedAt].
 */
@Serializable
data class BookmarksResponse(val bookmarks: List<Bookmark> = emptyList())

/** One progress write. [listenedMs] feeds listening stats; [streamed] is false for a played offline copy. */
@Serializable
data class SyncProgressEntry(
    val itemId: String,
    val targetType: String = TargetType.BOOK,
    val positionMs: Long,
    val durationMs: Long,
    val isFinished: Boolean,
    val clientUpdatedAt: Long,
    val deviceId: String,
    val listenedMs: Long? = null,
    val streamed: Boolean? = null,
)

/** A bookmark write, `op` = `upsert` or `delete`. */
@OptIn(ExperimentalSerializationApi::class)
@Serializable
@JsonClassDiscriminator("op")
sealed interface SyncBookmarkOp {
    val id: String
    val clientUpdatedAt: Long

    @Serializable
    @SerialName("upsert")
    data class Upsert(
        override val id: String,
        val itemId: String,
        val positionMs: Long,
        val note: String = "",
        override val clientUpdatedAt: Long,
    ) : SyncBookmarkOp

    @Serializable
    @SerialName("delete")
    data class Delete(
        override val id: String,
        override val clientUpdatedAt: Long,
    ) : SyncBookmarkOp
}

/** A track play. [contextType] is `album`, `playlist`, `liked` or `radio`. */
@Serializable
data class PlayEntry(
    val clientId: String,
    val trackId: String,
    val contextType: String? = null,
    val contextId: String? = null,
    val startedAt: Long,
    val listenedMs: Long,
    val deviceId: String,
    val streamed: Boolean? = null,
)

/**
 * The server requires `contextType` and `contextId` to be present (null for a play outside any context), but the
 * shared Json drops null properties. This writes them back as explicit nulls.
 */
internal object PlaysSerializer : JsonTransformingSerializer<List<PlayEntry>>(ListSerializer(PlayEntry.serializer())) {
    override fun transformSerialize(element: JsonElement): JsonElement = JsonArray(
        element.jsonArray.map { play ->
            val obj = play as JsonObject
            JsonObject(mapOf("contextType" to JsonNull, "contextId" to JsonNull) + obj)
        },
    )
}

/** At most 200 entries per list. */
@Serializable
data class SyncRequest(
    val progress: List<SyncProgressEntry> = emptyList(),
    val bookmarks: List<SyncBookmarkOp> = emptyList(),
    @Serializable(with = PlaysSerializer::class)
    val plays: List<PlayEntry> = emptyList(),
)

/** A per-entry failure. See [SyncErrors.PERMANENT] for the codes that must not be retried. */
@Serializable
data class EntryError(val code: String)

@Serializable
data class SyncProgressResult(
    val itemId: String,
    val targetType: String = TargetType.BOOK,
    val applied: Boolean = false,
    /** The winning row: ours when [applied], the server's newer one otherwise. */
    val progress: ProgressRow? = null,
    val error: EntryError? = null,
)

@Serializable
data class SyncBookmarkResult(
    val id: String,
    val applied: Boolean = false,
    val bookmark: Bookmark? = null,
    val error: EntryError? = null,
)

@Serializable
data class SyncPlayResult(
    val clientId: String,
    val recorded: Boolean = false,
    val error: EntryError? = null,
)

@Serializable
data class SyncResponse(
    val progress: List<SyncProgressResult> = emptyList(),
    val bookmarks: List<SyncBookmarkResult> = emptyList(),
    val plays: List<SyncPlayResult> = emptyList(),
)
