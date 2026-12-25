package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

// Snippet sharing (docs/API.md "Sharing", packages/api/src/shares.ts). Unknown keys are ignored by the app's Json.

/** `kind` of a share on the wire. `book` is an audiobook; sermons are items too but are told apart. */
object ShareKinds {
    const val TRACK = "track"
    const val EPISODE = "episode"
    const val BOOK = "book"
    const val SERMON = "sermon"

    /** A whole playlist (or Liked Songs): a snapshot of its songs, each up to the music cap. */
    const val PLAYLIST = "playlist"
}

/** `state` of a share: `preparing` while the clip is cut, `ready`, or `failed` (with a [ShareOut.failure]). */
object ShareStates {
    const val PREPARING = "preparing"
    const val READY = "ready"
    const val FAILED = "failed"
}

/** What the server allows. [enabled] false means no new links: hide every Share action. */
@Serializable
data class ShareLimits(
    val enabled: Boolean = false,
    val minMs: Long = 5_000,
    val maxMusicMs: Long = 60_000,
    val maxSpokenMs: Long = 300_000,
    val ttlDays: Int = 30,
    val maxActive: Int = 100,
    /** The most songs a shared playlist may hold; 0 means playlist links are off. An older server omits it. */
    val maxPlaylistTracks: Int = 0,
)

@Serializable
data class ShareOut(
    val id: String,
    val kind: String,
    val targetId: String,
    val title: String,
    val subtitle: String? = null,
    /** The range actually used, in the whole item (a book's files are one timeline). */
    val startMs: Long,
    val endMs: Long,
    val createdAt: Long = 0,
    val expiresAt: Long = 0,
    val state: String = ShareStates.PREPARING,
    /** `source_unavailable`, `unsupported_audio`, `too_large` or `build_failed` when [state] is `failed`. */
    val failure: String? = null,
    /** Absolute in nearly every setup; may be a path (see [path]) when the server has no public address. */
    val url: String = "",
    val path: String = "",
    val playCount: Int = 0,
    val lastPlayedAt: Long? = null,
    /** A playlist link's song count; null or absent for every other kind. */
    val trackCount: Int? = null,
)

@Serializable
data class SharesResponse(val limits: ShareLimits = ShareLimits(), val shares: List<ShareOut> = emptyList())

/**
 * The create body. A playlist share has no range and the server rejects one, so [startMs] and [endMs] are null for it
 * and are left out of the JSON (the app's Json has `explicitNulls = false`).
 */
@Serializable
data class CreateShareRequest(val kind: String, val id: String, val startMs: Long? = null, val endMs: Long? = null)

/** One row of the admin list: a share plus whose it is. */
@Serializable
data class AdminShareOut(
    val id: String,
    val kind: String,
    val targetId: String,
    val title: String,
    val subtitle: String? = null,
    val startMs: Long,
    val endMs: Long,
    val createdAt: Long = 0,
    val expiresAt: Long = 0,
    val state: String = ShareStates.PREPARING,
    val failure: String? = null,
    val url: String = "",
    val path: String = "",
    val playCount: Int = 0,
    val lastPlayedAt: Long? = null,
    val trackCount: Int? = null,
    val userId: String = "",
    val username: String = "",
)

@Serializable
data class AdminSharesResponse(val shares: List<AdminShareOut> = emptyList(), val nextCursor: String? = null)
