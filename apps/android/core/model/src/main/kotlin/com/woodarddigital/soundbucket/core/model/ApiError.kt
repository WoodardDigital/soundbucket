package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

/** The server's error body: `{"error": {"code": "...", "message": "..."}}` (docs/API.md "Error shape"). */
@Serializable
data class ApiErrorEnvelope(val error: ApiErrorBody)

@Serializable
data class ApiErrorBody(val code: String, val message: String = "", val podcastId: String? = null,
    /** `youtube_not_ready`: `downloading`, `not_downloaded` or `failed`, with [reason] for a failure. */
    val state: String? = null,
    val reason: String? = null,
    /** `invalid_range` (sharing): the longest and shortest clip for the kind, in ms. */
    val maxMs: Long? = null,
    val minMs: Long? = null,
    /** `playlist_too_long` (sharing): the most songs a shared playlist may hold. */
    val maxTracks: Int? = null,
    /** `step_up_required` / `step_up_failed`: what the person must prove, `password` and (with two-factor on) `totp`. */
    val factors: List<String>? = null,
)

/** Error codes clients branch on. */
object ErrorCodes {
    const val INVALID_REQUEST = "invalid_request"
    const val UNAUTHORIZED = "unauthorized"
    const val MFA_SETUP_REQUIRED = "mfa_setup_required"
    const val RATE_LIMITED = "rate_limited"
    const val INVALID_CREDENTIALS = "invalid_credentials"
    const val INVALID_CHALLENGE = "invalid_challenge"
    const val INVALID_CODE = "invalid_code"
    const val INVALID_USERNAME = "invalid_username"
    const val INVALID_PASSWORD = "invalid_password"
    const val USERNAME_TAKEN = "username_taken"
    const val SETUP_COMPLETE = "setup_complete"
    const val INVALID_SETUP_TOKEN = "invalid_setup_token"
    const val INVITE_NOT_FOUND = "invite_not_found"
    const val INVITE_EXPIRED = "invite_expired"
    const val INVITE_REVOKED = "invite_revoked"
    const val INVITE_USED_UP = "invite_used_up"
    const val TOTP_ALREADY_ENABLED = "totp_already_enabled"
    const val NO_PENDING_ENROLMENT = "no_pending_enrolment"
    const val NOT_FOUND = "not_found"
    const val FORBIDDEN = "forbidden"
    const val INVALID_DURATION = "invalid_duration"
    const val TIMESTAMP_TOO_OLD = "timestamp_too_old"
    const val LIKES_FULL = "likes_full"
    const val PODCASTS_DISABLED = "podcasts_disabled"
}

/**
 * Per-entry error codes from `POST /api/sync`. An entry that fails with one of these can never succeed on retry, so the
 * outbox drops it; any other error (or a transport failure) is retried.
 */
object SyncErrors {
    val PERMANENT: Set<String> = setOf(
        ErrorCodes.NOT_FOUND,
        ErrorCodes.INVALID_DURATION,
        ErrorCodes.TIMESTAMP_TOO_OLD,
        ErrorCodes.INVALID_REQUEST,
    )

    fun isPermanent(code: String?): Boolean = code != null && code in PERMANENT
}
