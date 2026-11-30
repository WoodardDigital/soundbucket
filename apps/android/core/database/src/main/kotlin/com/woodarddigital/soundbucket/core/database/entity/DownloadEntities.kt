package com.woodarddigital.soundbucket.core.database.entity

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey

/** What a download group is. Group ids are `book:<id>`, `album:<id>`, `playlist:<id>`, `liked` and `episode:<id>`. */
object DownloadKind {
    const val BOOK = "book"
    const val ALBUM = "album"
    const val PLAYLIST = "playlist"
    const val LIKED = "liked"
    const val EPISODE = "episode"

    fun groupId(kind: String, targetId: String): String = if (kind == LIKED) LIKED else "$kind:$targetId"
}

/** Group state values. A group is [COMPLETE] only when every one of its files is done. */
object DownloadState {
    const val QUEUED = "queued"
    const val DOWNLOADING = "downloading"
    /** A video episode whose audio is being extracted on the server. */
    const val PREPARING = "preparing"
    const val COMPLETE = "complete"
    const val ERROR = "error"
    /** Cancelled by the user: finished files stay, Resume queues the rest. */
    const val PAUSED = "paused"
}

/** File state values. */
object DownloadFileState {
    const val QUEUED = "queued"
    const val ACTIVE = "active"
    const val DONE = "done"
    const val ERROR = "error"
}

/**
 * One thing the user asked to keep: a book, album, playlist, Liked songs or an episode. Titles are copied here so the
 * Downloads screen works with nothing else cached. [auto] marks a download made by an auto-download rule.
 */
@Entity(tableName = "downloads", indices = [Index("kind"), Index("state"), Index("podcastId")])
data class DownloadEntity(
    @PrimaryKey val id: String,
    val kind: String,
    val targetId: String,
    val title: String,
    val subtitle: String? = null,
    val coverHash: String? = null,
    val state: String = DownloadState.QUEUED,
    val totalBytes: Long = 0,
    val doneBytes: Long = 0,
    val fileCount: Int = 0,
    val doneFiles: Int = 0,
    /** Tracks of a playlist that the account may not download. */
    val skipped: Int = 0,
    val error: String? = null,
    val errorCode: String? = null,
    val note: String? = null,
    /** The server's copy changed since the download was made ("Update download"). */
    val stale: Boolean = false,
    /** The server answered 404: the copy stays playable, the screen says "No longer on the server". */
    val gone: Boolean = false,
    val auto: Boolean = false,
    /** Episodes only: the show, for rules and "keep newest N". */
    val podcastId: String? = null,
    /** A signature of what was downloaded (smart playlist hash, updatedAt, track ids) to detect staleness. */
    val contentHash: String? = null,
    val addedAt: Long,
    val finishedAt: Long? = null,
)

/**
 * One file on disk. Tracks, book files and episodes are keyed by what they are, so an album and a playlist that both
 * list a song share one file ([DownloadMemberEntity] links groups to files).
 */
@Entity(tableName = "download_files", indices = [Index("state")])
data class DownloadFileEntity(
    @PrimaryKey val fileKey: String,
    /** `book`, `track` or `episode`. */
    val kind: String,
    val ownerId: String,
    /** A book's file id. */
    val fileId: String? = null,
    val path: String,
    /** Server path to fetch (relative, starts with `/api/`). Video episodes carry their query string. */
    val urlPath: String,
    /** Expected size in bytes, 0 while unknown (an episode feed may not say). */
    val size: Long = 0,
    val bytesDone: Long = 0,
    val etag: String? = null,
    val state: String = DownloadFileState.QUEUED,
    val errorCode: String? = null,
    val mime: String? = null,
    /** An episode whose video must be turned into audio on the server before it can be fetched. */
    val needsAudioPrep: Boolean = false,
    val attempts: Int = 0,
) {
    companion object {
        fun bookKey(itemId: String, fileId: String) = "book:$itemId:$fileId"
        fun trackKey(trackId: String) = "track:$trackId"
        fun episodeKey(episodeId: String) = "episode:$episodeId"
    }
}

@Entity(
    tableName = "download_members",
    primaryKeys = ["downloadId", "fileKey"],
    foreignKeys = [ForeignKey(DownloadEntity::class, ["id"], ["downloadId"], onDelete = ForeignKey.CASCADE)],
    indices = [Index("fileKey")],
)
data class DownloadMemberEntity(val downloadId: String, val fileKey: String, val position: Int)

/**
 * "The user removed this by hand": rules never fetch it again. Keys are group ids (`episode:<id>`, `liked`,
 * `playlist:<id>`). A manual download of the same thing, or turning its rule off and on, clears the tombstone.
 */
@Entity(tableName = "download_tombstones", indices = [Index("podcastId", "at")])
data class DownloadTombstoneEntity(
    @PrimaryKey val key: String,
    val podcastId: String? = null,
    val at: Long,
)

/** Values for [AutoRuleEntity.kind]. */
object AutoRuleKind {
    const val PODCAST = "podcast"
    const val LIKED = "liked"
    const val PLAYLIST = "playlist"

    fun ruleId(kind: String, targetId: String): String = if (kind == LIKED) LIKED else "$kind:$targetId"
}

/**
 * An auto-download rule. A podcast rule keeps the newest [keepCount] unplayed episodes and deletes played ones
 * [deletePlayedDays] days after they finished (null: keep them). Liked and playlist rules keep the whole list.
 */
@Entity(tableName = "auto_rules", indices = [Index("kind")])
data class AutoRuleEntity(
    @PrimaryKey val id: String,
    val kind: String,
    val targetId: String,
    val title: String,
    val keepCount: Int = 0,
    @ColumnInfo(defaultValue = "NULL") val deletePlayedDays: Int? = null,
    val createdAt: Long,
)
