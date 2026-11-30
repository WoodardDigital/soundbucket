package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

// Request and response bodies of the podcast write routes. Hand-written from packages/api/src/podcasts.ts.

/** One result of `GET /api/podcasts/discover`. No artwork is returned. */
@Serializable
data class DiscoverResult(
    val title: String,
    val author: String? = null,
    val feedUrl: String,
    val itunesId: String? = null,
    val episodeCount: Int? = null,
)

@Serializable
data class DiscoverResponse(val results: List<DiscoverResult> = emptyList())

/** [retention.value] is required for `last_n` and `days`. [backfill] is 0 for none. */
@Serializable
data class PodcastCreateRequest(
    val libraryId: String,
    val feedUrl: String,
    val storageMode: String? = null,
    val retention: Retention? = null,
    val keepVideo: Boolean? = null,
    val backfill: Int? = null,
)

@Serializable
data class PodcastPatchRequest(
    val storageMode: String? = null,
    val retention: Retention? = null,
    val keepVideo: Boolean? = null,
    val backfill: Int? = null,
    val pollIntervalMinutes: Int? = null,
)

@Serializable
data class PodcastRefreshResponse(val queued: Boolean = false)

@Serializable
data class ClearPreservedRequest(val includePinned: Boolean = false)

@Serializable
data class ClearPreservedResponse(val expired: Int = 0)

@Serializable
data class EpisodePinRequest(val pinned: Boolean)
