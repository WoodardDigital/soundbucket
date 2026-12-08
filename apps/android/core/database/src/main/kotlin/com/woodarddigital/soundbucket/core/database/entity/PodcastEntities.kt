package com.woodarddigital.soundbucket.core.database.entity

import androidx.room.Embedded
import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

/** A show. Detail columns (from `GET /api/podcasts/:id`) are null until a detail was cached. */
@Entity(
    tableName = "podcasts",
    indices = [Index("libraryId"), Index("followed"), Index("title")],
)
data class PodcastEntity(
    @PrimaryKey val id: String,
    val libraryId: String,
    val title: String,
    val author: String?,
    val coverHash: String?,
    /** `stream` or `preserve`. */
    val storageMode: String,
    val episodeCount: Int,
    val unplayedCount: Int,
    val latestEpisodeAt: Long?,
    val followed: Boolean,
    /** `ok`, `error`, `gone` or `pending`. */
    val feedStatus: String,
    val lastPolledAt: Long?,
    val addedAt: Long,
    val description: String? = null,
    val siteUrl: String? = null,
    val language: String? = null,
    val explicit: Boolean? = null,
    /** `all`, `last_n` or `days`. */
    val retentionKind: String? = null,
    val retentionValue: Int? = null,
    val keepVideo: Boolean? = null,
    val canManage: Boolean? = null,
    val canDownload: Boolean? = null,
    val preservedCount: Int? = null,
    val storageFullCount: Int? = null,
    val feedUrl: String? = null,
    val lastError: String? = null,
    val consecutiveFailures: Int? = null,
    val nextPollAt: Long? = null,
    val pollIntervalMinutes: Int? = null,
    val detailFetchedAt: Long? = null,
)

data class PodcastSummaryRow(
    val id: String,
    val libraryId: String,
    val title: String,
    val author: String?,
    val coverHash: String?,
    val storageMode: String,
    val episodeCount: Int,
    val unplayedCount: Int,
    val latestEpisodeAt: Long?,
    val followed: Boolean,
    val feedStatus: String,
    val lastPolledAt: Long?,
    val addedAt: Long,
)

/** An episode. Its progress lives in [ProgressEntity] (`targetType = episode`). */
@Entity(
    tableName = "episodes",
    indices = [Index("podcastId", "pubDate"), Index("pubDate"), Index("libraryId"), Index("title")],
)
data class EpisodeEntity(
    @PrimaryKey val id: String,
    val podcastId: String,
    val podcastTitle: String,
    val libraryId: String,
    val title: String,
    val pubDate: Long,
    val durationMs: Long?,
    /** `audio` or `video`. */
    val mediaKind: String,
    val season: Int?,
    val number: Int?,
    /** `full`, `trailer` or `bonus`. */
    val type: String,
    val explicit: Boolean,
    val preserved: Boolean,
    val pinned: Boolean,
    val canDownload: Boolean,
    val coverHash: String?,
    val description: String? = null,
    val enclosureSize: Long? = null,
    /** `none`, `queued`, `running`, `done` or `failed`. */
    val preserveState: String? = null,
    val canPin: Boolean? = null,
    val detailFetchedAt: Long? = null,
)

data class EpisodeSummaryRow(
    val id: String,
    val podcastId: String,
    val podcastTitle: String,
    val libraryId: String,
    val title: String,
    val pubDate: Long,
    val durationMs: Long?,
    val mediaKind: String,
    val season: Int?,
    val number: Int?,
    val type: String,
    val explicit: Boolean,
    val preserved: Boolean,
    val pinned: Boolean,
    val canDownload: Boolean,
    val coverHash: String?,
)

/** A summary row that also carries the copy state; kept apart so a summary without one never wipes a stored state. */
data class EpisodeSummaryStateRow(
    @Embedded val row: EpisodeSummaryRow,
    val preserveState: String,
)
