package com.woodarddigital.soundbucket.core.network

import com.woodarddigital.soundbucket.core.model.ApiErrorEnvelope
import java.io.IOException
import kotlinx.serialization.json.Json

/**
 * A failed API call, in the server's error shape (docs/API.md "Error shape"). [status] is 0 and [isNetwork] true
 * when the server could not be reached. Branch on [code], not on [message].
 */
class ApiException(
    val status: Int,
    val code: String,
    message: String,
    val retryAfterSec: Int? = null,
    val isNetwork: Boolean = false,
    cause: Throwable? = null,
    /** `already_subscribed` names the show that is already there. */
    val podcastId: String? = null,
    /** `youtube_not_ready` carries the episode's [state] (`downloading`, `not_downloaded`, `failed`) and a failure [reason]. */
    val state: String? = null,
    val reason: String? = null,
    /** `invalid_range` (sharing) carries the clip length limits for the kind. */
    val maxMs: Long? = null,
    val minMs: Long? = null,
    /** `playlist_too_long` (sharing) carries the most songs a shared playlist may hold. */
    val maxTracks: Int? = null,
    /** `step_up_required` / `step_up_failed` name the factors to ask for (`password`, `totp`). */
    val factors: List<String>? = null,
) : IOException(message, cause) {
    companion object {
        const val NETWORK = "network_error"

        fun network(cause: Throwable): ApiException =
            ApiException(0, NETWORK, cause.message ?: "network error", isNetwork = true, cause = cause)

        /** Builds the exception for a non-2xx response; copes with bodies that are not the error shape. */
        fun fromResponse(status: Int, body: String?, retryAfterHeader: String?, json: Json): ApiException {
            val parsed = body
                ?.takeIf { it.isNotBlank() }
                ?.let { runCatching { json.decodeFromString(ApiErrorEnvelope.serializer(), it).error }.getOrNull() }
            val code = parsed?.code ?: defaultCode(status)
            val retry = retryAfterHeader?.trim()?.toIntOrNull()?.coerceAtLeast(1)
            return ApiException(status, code, parsed?.message ?: "http $status", retry, podcastId = parsed?.podcastId, state = parsed?.state, reason = parsed?.reason, maxMs = parsed?.maxMs, minMs = parsed?.minMs, maxTracks = parsed?.maxTracks, factors = parsed?.factors)
        }

        private fun defaultCode(status: Int): String = when (status) {
            400 -> "bad_request"
            401 -> "unauthorized"
            404 -> "not_found"
            429 -> "rate_limited"
            in 500..599 -> "internal_error"
            else -> "http_$status"
        }
    }
}

/**
 * The bytes of a request body could not be read from their source (a picked file that moved, shrank, or whose read
 * grant was revoked). Thrown by a request body's `writeTo`; [ErrorMappingInterceptor] turns it into an [ApiException]
 * with code [SOURCE_UNREADABLE] (not a network error, so nobody waits for a connection that would not help). Any
 * exception from the source is wrapped in this, because OkHttp rethrows a non-IO exception from `writeTo` on its
 * dispatcher thread, which crashes the process.
 */
class SourceReadException(message: String, cause: Throwable? = null) : IOException(message, cause)

/** [ApiException.code] of a call whose request body could not be read (see [SourceReadException]). */
const val SOURCE_UNREADABLE = "source_unreadable"
