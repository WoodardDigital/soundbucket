package com.woodarddigital.soundbucket.core.database.entity

import androidx.room.Embedded
import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

/**
 * A cached sermon (`GET /api/sermons`). The progress lives in the shared `progress` table (target type `book`, the sermon
 * id), as the player and the progress outbox use it. [detailFetchedAt] is null until `GET /api/sermons/:id` was cached
 * (that also decides [canDownload]).
 */
@Entity(
    tableName = "sermons",
    indices = [Index("libraryId"), Index("preacherId"), Index("seriesId"), Index("preachedOn"), Index("addedAt")],
)
data class SermonEntity(
    @PrimaryKey val id: String,
    val libraryId: String,
    val title: String,
    val preacherId: String?,
    val preacherName: String?,
    val seriesId: String?,
    val seriesName: String?,
    val seriesPosition: Double?,
    /** `YYYY`, `YYYY-MM` or `YYYY-MM-DD`, as the server stored it. */
    val preachedOn: String?,
    val durationMs: Long?,
    val coverHash: String?,
    val addedAt: Long,
    val canDownload: Boolean? = null,
    val detailFetchedAt: Long? = null,
)

/** The columns a list response carries; upserting these never touches [SermonEntity.canDownload] or the detail time. */
data class SermonSummaryRow(
    val id: String,
    val libraryId: String,
    val title: String,
    val preacherId: String?,
    val preacherName: String?,
    val seriesId: String?,
    val seriesName: String?,
    val seriesPosition: Double?,
    val preachedOn: String?,
    val durationMs: Long?,
    val coverHash: String?,
    val addedAt: Long,
)

/**
 * Which sermons a list query (`sermons:list:<filters>`) has loaded, in server order. A first-page refresh replaces the
 * query's members, so a sermon the server stopped returning is no longer a member of anything and gets pruned.
 */
@Entity(
    tableName = "sermon_list_members",
    primaryKeys = ["listKey", "sermonId"],
    indices = [Index("sermonId")],
)
data class SermonListMemberEntity(
    val listKey: String,
    val sermonId: String,
    val position: Int,
)

data class SermonWithProgress(
    @Embedded val sermon: SermonEntity,
    @Embedded(prefix = "p_") val progress: ProgressEntity?,
)
