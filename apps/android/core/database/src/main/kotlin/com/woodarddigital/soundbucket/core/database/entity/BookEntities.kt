package com.woodarddigital.soundbucket.core.database.entity

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey
import com.woodarddigital.soundbucket.core.database.sortKey

/** A library the user can see (`GET /api/me`). `position` keeps the server's order. */
@Entity(tableName = "libraries", indices = [Index("kind")])
data class LibraryEntity(
    @PrimaryKey val id: String,
    val name: String,
    /** `book`, `music` or `podcast`. */
    val kind: String,
    /** `listener` or `library_admin`. */
    val role: String,
    val canDownload: Boolean,
    val canUpload: Boolean = false,
    val owned: Boolean = false,
    /** `s3` or `gdrive`. */
    val storageType: String = "s3",
    @ColumnInfo(name = "isPrivate") val isPrivate: Boolean = false,
    val sharedBy: String? = null,
    val position: Int = 0,
    /** Book libraries: `folders` or `sermons`; null when the server did not say (treat as `folders`). */
    val bookLayout: String? = null,
)

/**
 * A book. The summary columns come from list responses, the nullable detail columns from `GET /api/items/:id`
 * (`detailFetchedAt` is null until a detail was cached). `authors`, `narrators` and `series` are JSON text
 * (see `RefJson`); `authorsText` is the names joined with ", " for sorting and search.
 */
@Entity(
    tableName = "books",
    indices = [Index("libraryId"), Index("addedAt"), Index("titleKey"), Index("authorKey")],
)
data class BookEntity(
    @PrimaryKey val id: String,
    val libraryId: String,
    val title: String,
    val subtitle: String?,
    val authorsJson: String,
    val narratorsJson: String,
    val seriesJson: String,
    val authorsText: String,
    val durationMs: Long,
    val coverHash: String?,
    val addedAt: Long,
    val description: String? = null,
    val publishYear: Int? = null,
    val language: String? = null,
    val isbn: String? = null,
    val asin: String? = null,
    val canDownload: Boolean? = null,
    val detailFetchedAt: Long? = null,
    /** Sort keys (schema 8): see [sortKey]. Derived from the text above; never set them by hand. */
    @ColumnInfo(defaultValue = "''") val titleKey: String = sortKey(title),
    @ColumnInfo(defaultValue = "''") val authorKey: String = sortKey(authorsText),
)

/** The columns a list response carries. Upserting these never touches the detail columns. */
data class BookSummaryRow(
    val id: String,
    val libraryId: String,
    val title: String,
    val subtitle: String?,
    val authorsJson: String,
    val narratorsJson: String,
    val seriesJson: String,
    val authorsText: String,
    val durationMs: Long,
    val coverHash: String?,
    val addedAt: Long,
    val publishYear: Int? = null,
    val titleKey: String = sortKey(title),
    val authorKey: String = sortKey(authorsText),
)

@Entity(
    tableName = "book_files",
    primaryKeys = ["itemId", "idx"],
    foreignKeys = [ForeignKey(BookEntity::class, ["id"], ["itemId"], onDelete = ForeignKey.CASCADE)],
    indices = [Index("id", unique = true)],
)
data class BookFileEntity(
    val id: String,
    val itemId: String,
    val idx: Int,
    val offsetMs: Long,
    val durationMs: Long,
    val size: Long,
    val mime: String?,
    val codec: String?,
    val bitrate: Int?,
    val downloadPath: String,
)

@Entity(
    tableName = "book_chapters",
    primaryKeys = ["itemId", "idx"],
    foreignKeys = [ForeignKey(BookEntity::class, ["id"], ["itemId"], onDelete = ForeignKey.CASCADE)],
)
data class BookChapterEntity(
    val itemId: String,
    val idx: Int,
    val startMs: Long,
    val endMs: Long,
    val title: String,
)

/**
 * A bookmark. `deletedAt` is a tombstone: a deleted bookmark stays so an older copy from the server cannot bring it
 * back. Pending writes live in the outbox, not here. No foreign key: bookmarks can arrive before their book is cached.
 */
@Entity(tableName = "bookmarks", indices = [Index("itemId", "positionMs")])
data class BookmarkEntity(
    @PrimaryKey val id: String,
    val itemId: String,
    val positionMs: Long,
    val note: String,
    val createdAt: Long,
    val updatedAt: Long,
    val deletedAt: Long? = null,
)
