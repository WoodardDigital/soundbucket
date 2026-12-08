package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

// Podcasts (phase 4). Hand-written from packages/api/src/podcasts.ts. Enum-like fields are Strings so a newer
// server's extra values never fail a decode.

/** [kind] is `all`, `last_n` or `days`. */
@Serializable
data class Retention(val kind: String = "all", val value: Int? = null)

/** [storageMode] is `stream` or `preserve`; [feedStatus] is `ok`, `error`, `gone` or `pending`. */
@Serializable
data class PodcastSummary(
    val kind: String = "podcast",
    val id: String,
    val libraryId: String,
    val title: String,
    val author: String? = null,
    val coverHash: String? = null,
    val storageMode: String = "stream",
    val episodeCount: Int = 0,
    val unplayedCount: Int = 0,
    val latestEpisodeAt: Long? = null,
    val followed: Boolean = false,
    val feedStatus: String = "ok",
    val lastPolledAt: Long? = null,
    val addedAt: Long = 0,
)

/** The manager-only fields (feed URL, errors, poll schedule) are null for everyone else. */
@Serializable
data class PodcastDetail(
    val kind: String = "podcast",
    val id: String,
    val libraryId: String,
    val title: String,
    val author: String? = null,
    val coverHash: String? = null,
    val storageMode: String = "stream",
    val episodeCount: Int = 0,
    val unplayedCount: Int = 0,
    val latestEpisodeAt: Long? = null,
    val followed: Boolean = false,
    val feedStatus: String = "ok",
    val lastPolledAt: Long? = null,
    val addedAt: Long = 0,
    val description: String? = null,
    val siteUrl: String? = null,
    val language: String? = null,
    val explicit: Boolean = false,
    val retention: Retention = Retention(),
    val keepVideo: Boolean = false,
    val canManage: Boolean = false,
    val canDownload: Boolean = false,
    val preservedCount: Int = 0,
    val storageFullCount: Int? = null,
    val feedUrl: String? = null,
    val lastError: String? = null,
    val consecutiveFailures: Int? = null,
    val nextPollAt: Long? = null,
    val pollIntervalMinutes: Int? = null,
    val youtube: YoutubeSourceInfo? = null,
) {
    fun toSummary() = PodcastSummary(
        kind, id, libraryId, title, author, coverHash, storageMode, episodeCount, unplayedCount, latestEpisodeAt,
        followed, feedStatus, lastPolledAt, addedAt,
    )
}

@Serializable
data class EpisodeProgress(
    val positionMs: Long,
    val durationMs: Long = 0,
    val isFinished: Boolean = false,
    val updatedAt: Long = 0,
)

/** [mediaKind] is `audio` or `video`; [type] is `full`, `trailer` or `bonus`. */
@Serializable
data class EpisodeSummary(
    val kind: String = "episode",
    val id: String,
    val podcastId: String,
    val podcastTitle: String = "",
    val libraryId: String,
    val title: String,
    val pubDate: Long = 0,
    val durationMs: Long? = null,
    val mediaKind: String = "audio",
    val season: Int? = null,
    val number: Int? = null,
    val type: String = "full",
    val explicit: Boolean = false,
    val preserved: Boolean = false,
    val pinned: Boolean = false,
    val canDownload: Boolean = false,
    val coverHash: String? = null,
    val progress: EpisodeProgress? = null,
    /** Copy state (`none`, `queued`, `running`, `done`, `failed`) when the server says; absent on older servers. */
    val preserveState: String? = null,
) : ContinueListeningEntry

/** [preserveState] is `none`, `queued`, `running`, `done` or `failed`. */
@Serializable
data class EpisodeDetail(
    val kind: String = "episode",
    val id: String,
    val podcastId: String,
    val podcastTitle: String = "",
    val libraryId: String,
    val title: String,
    val pubDate: Long = 0,
    val durationMs: Long? = null,
    val mediaKind: String = "audio",
    val season: Int? = null,
    val number: Int? = null,
    val type: String = "full",
    val explicit: Boolean = false,
    val preserved: Boolean = false,
    val pinned: Boolean = false,
    val canDownload: Boolean = false,
    val coverHash: String? = null,
    val progress: EpisodeProgress? = null,
    val description: String? = null,
    val enclosureSize: Long? = null,
    val preserveState: String = "none",
    val canPin: Boolean = false,
    /** The file the episode plays from, when the server says (skip segments only apply to the file they were computed on). */
    val fileId: String? = null,
) {
    fun toSummary() = EpisodeSummary(
        kind, id, podcastId, podcastTitle, libraryId, title, pubDate, durationMs, mediaKind, season, number, type,
        explicit, preserved, pinned, canDownload, coverHash, progress, preserveState,
    )
}

@Serializable
data class StorageUsage(val usedBytes: Long = 0, val maxBytes: Long = 0)

/** What the caller may do with podcasts on this server. [preserveReason] is `read_only`, `no_allowance` or `full`. */
@Serializable
data class PodcastCapabilities(
    val enabled: Boolean = false,
    val preserve: Boolean = false,
    val preserveReason: String? = null,
    val storage: StorageUsage? = null,
    val discovery: Boolean = false,
)

@Serializable
data class PodcastsResponse(
    val podcasts: List<PodcastSummary> = emptyList(),
    val total: Int = 0,
    val capabilities: PodcastCapabilities = PodcastCapabilities(),
)

@Serializable
data class EpisodesResponse(val episodes: List<EpisodeSummary> = emptyList(), val total: Int = 0)

@Serializable
data class PodcastSearchResponse(
    val podcasts: List<PodcastSummary> = emptyList(),
    val episodes: List<EpisodeSummary> = emptyList(),
)
