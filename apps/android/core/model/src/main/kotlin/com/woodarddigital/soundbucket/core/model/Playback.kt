package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

// Playback: stream URLs, radio and client error reports. Hand-written from packages/api/src (index.ts, music.ts,
// podcasts.ts, client-errors.ts).

/** One file of a book's stream. [url] is presigned, or a relative `/api/media/...` path on Drive libraries. */
@Serializable
data class ItemStreamFile(
    val fileId: String,
    val idx: Int = 0,
    val url: String,
    val offsetMs: Long = 0,
    val durationMs: Long = 0,
    val mime: String = "",
)

/** `GET /api/items/:id/stream`. [expiresAt] is epoch ms. */
@Serializable
data class ItemStreamResponse(val expiresAt: Long, val files: List<ItemStreamFile> = emptyList())

@Serializable
data class TrackStreamsRequest(val trackIds: List<String>)

@Serializable
data class TrackStream(val trackId: String, val url: String, val mime: String = "", val durationMs: Long = 0)

/** `POST /api/tracks/streams`. Ids in [unavailable] cannot be played (hidden, removed): skip them. */
@Serializable
data class TrackStreamsResponse(
    val expiresAt: Long,
    val tracks: List<TrackStream> = emptyList(),
    val unavailable: List<String> = emptyList(),
)

/** [source] is `presigned`, `direct` or `proxy`. [fallbackUrl] is always the server's proxy URL. */
@Serializable
data class EpisodeStreamResponse(
    val expiresAt: Long,
    val source: String = "presigned",
    val url: String,
    val mime: String = "",
    val durationMs: Long? = null,
    val mediaKind: String = "audio",
    val fallbackUrl: String = "",
    val fileId: String? = null,
)

/** [type] is `track`, `album`, `artist`, `genre`, `liked` or `tracks` ([ids], 1..10). */
@Serializable
data class RadioSeed(val type: String, val id: String? = null, val ids: List<String>? = null)

@Serializable
data class RadioRequest(
    val seed: RadioSeed,
    val exclude: List<String>? = null,
    val limit: Int = 25,
    val session: String? = null,
)

@Serializable
data class RadioResponse(
    val tracks: List<TrackSummary> = emptyList(),
    val session: String = "",
    val seedTitle: String = "",
)

/** `POST /api/client-errors` (log only). [kind] is `playback` for the player. */
@Serializable
data class ClientErrorReport(
    val kind: String,
    val message: String,
    val page: String,
    val appVersion: String,
    val context: Map<String, String>? = null,
)
