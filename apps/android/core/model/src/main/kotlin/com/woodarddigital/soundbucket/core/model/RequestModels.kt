package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

/** Album request (Lidarr) wire types, beyond [RequestsConfig]. [MusicRequestView.status] is one of [RequestStatus]. */
object RequestStatus {
    const val PENDING = "pending_approval"
    const val REJECTED = "rejected"
    const val SENT = "sent"
    const val DOWNLOADING = "downloading"
    const val IMPORTED = "imported"
    const val AVAILABLE = "available"
    const val STALLED = "stalled"
    const val FAILED = "failed"
    const val CANCELLED = "cancelled"

    val OPEN = setOf(PENDING, SENT, DOWNLOADING, IMPORTED, STALLED)
}

@Serializable
data class RequesterRef(val id: String = "", val username: String = "")

@Serializable
data class MusicRequestView(
    val id: String,
    val mbid: String = "",
    val title: String = "",
    val artist: String = "",
    val year: Int? = null,
    val type: String? = null,
    val cover: String? = null,
    val status: String = RequestStatus.PENDING,
    val progress: Double? = null,
    val itemId: String? = null,
    val reason: String? = null,
    val error: String? = null,
    val requester: RequesterRef? = null,
    val mine: Boolean = true,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    val sentAt: Long? = null,
    val availableAt: Long? = null,
)

@Serializable
data class RequestListResponse(val requests: List<MusicRequestView> = emptyList(), val nextCursor: String? = null)

@Serializable
data class RequestRef(val id: String = "", val status: String = RequestStatus.PENDING)

@Serializable
data class RequestSearchResult(
    val mbid: String,
    val title: String = "",
    val artist: String = "",
    val year: Int? = null,
    val type: String? = null,
    val secondaryTypes: List<String> = emptyList(),
    val cover: String? = null,
    val inLibrary: String? = null,
    val request: RequestRef? = null,
)

@Serializable
data class RequestSearchResponse(val results: List<RequestSearchResult> = emptyList())

@Serializable
data class CreateRequestBody(val mbid: String)

@Serializable
data class CreateRequestResponse(val request: MusicRequestView, val joined: Boolean = false)

@Serializable
data class RequestActionResponse(val request: MusicRequestView)

@Serializable
data class RejectRequestBody(val reason: String? = null)
