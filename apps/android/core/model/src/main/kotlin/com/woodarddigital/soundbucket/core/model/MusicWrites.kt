package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

// Request and response bodies of the music write routes (likes, playlists, smart playlists). Hand-written from
// packages/api/src/music.ts. The shared Json drops null properties, so an absent optional field is simply omitted.

/**
 * One smart-playlist rule. Which [op] and [value] shapes are valid depends on [field] (see
 * `SmartRuleDraft` in core:data): a string, a number, `[low, high]`, a day count, a boolean or nothing (`never`).
 */
@Serializable
data class SmartRule(val field: String, val op: String, val value: JsonElement? = null)

@Serializable
data class SmartSort(val field: String, val order: String)

/** `rules` is 1 to 20 rows, [limit] is 1 to 500. [match] is `all` or `any`. */
@Serializable
data class SmartRules(val match: String, val rules: List<SmartRule>, val sort: SmartSort, val limit: Int = 100)

@Serializable
data class PlaylistCreateRequest(
    val name: String,
    val trackIds: List<String>? = null,
    val albumId: String? = null,
    val albumIds: List<String>? = null,
    val rules: SmartRules? = null,
)

/** Exactly one of the three is set. */
@Serializable
data class PlaylistAddRequest(
    val trackIds: List<String>? = null,
    val albumId: String? = null,
    val albumIds: List<String>? = null,
)

@Serializable
data class PlaylistAddResponse(val added: Int = 0, val skipped: Int = 0)

@Serializable
data class PlaylistOrderRequest(val trackIds: List<String>)

@Serializable
data class SmartPreviewRequest(val rules: SmartRules)

/** [total] counts every match; [tracks] is the first at most 50. */
@Serializable
data class SmartPreviewResponse(val total: Int = 0, val tracks: List<TrackSummary> = emptyList())

@Serializable
data class LikeResponse(val liked: Boolean = false, val likedAt: Long? = null)

@Serializable
data class BulkLikeRequest(val trackIds: List<String>, val liked: Boolean)

@Serializable
data class BulkLikeResponse(val changed: Int = 0, val skipped: Int = 0, val updatedAt: Long? = null)
