package com.woodarddigital.soundbucket.core.database.entity

import androidx.room.Embedded
import androidx.room.Entity

/** Values for [ProgressEntity.targetType]. */
object ProgressTargetType {
    const val BOOK = "book"
    const val EPISODE = "episode"
}

/**
 * Listening progress for a book or an episode. `clientUpdatedAt` decides last-write-wins; `serverUpdatedAt` is set once
 * the server has confirmed (or sent) the row and is null while only the outbox knows about it.
 */
@Entity(tableName = "progress", primaryKeys = ["targetType", "targetId"])
data class ProgressEntity(
    val targetType: String,
    val targetId: String,
    val positionMs: Long,
    val durationMs: Long,
    val isFinished: Boolean,
    val finishedAt: Long?,
    val clientUpdatedAt: Long,
    val serverUpdatedAt: Long? = null,
)

/** SELECT fragment that exposes a left-joined `p` (progress) row as the `p_` columns of an embedded [ProgressEntity]. */
internal const val PROGRESS_COLUMNS =
    "p.targetType AS p_targetType, p.targetId AS p_targetId, p.positionMs AS p_positionMs, " +
        "p.durationMs AS p_durationMs, p.isFinished AS p_isFinished, p.finishedAt AS p_finishedAt, " +
        "p.clientUpdatedAt AS p_clientUpdatedAt, p.serverUpdatedAt AS p_serverUpdatedAt"

data class BookWithProgress(
    @Embedded val book: BookEntity,
    @Embedded(prefix = "p_") val progress: ProgressEntity?,
)

data class EpisodeWithProgress(
    @Embedded val episode: EpisodeEntity,
    @Embedded(prefix = "p_") val progress: ProgressEntity?,
)
