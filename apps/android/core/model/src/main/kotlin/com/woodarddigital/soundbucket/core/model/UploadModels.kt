package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

/** Upload wire types (`/api/uploads`, `/api/uploaded`, user libraries). */

@Serializable
data class UploadHints(
    val author: String? = null,
    val title: String? = null,
    val series: String? = null,
    val sequence: String? = null,
    val narrator: String? = null,
    val year: String? = null,
    val artist: String? = null,
    val album: String? = null,
)

@Serializable
data class UploadFileInput(val name: String, val size: Long)

@Serializable
data class CreateUploadRequest(val libraryId: String, val files: List<UploadFileInput>, val hints: UploadHints? = null)

/** [status]: pending, uploading, uploaded, verifying, committed, rejected, cancelled, expired. */
@Serializable
data class UploadFile(
    val id: String,
    val name: String,
    val kind: String = "audio",
    val size: Long = 0,
    val chunkCount: Int = 1,
    val status: String = "pending",
    val rejectCode: String? = null,
    val receivedParts: List<Int>? = null,
    val receivedBytes: Long? = null,
    val folder: String? = null,
    val itemId: String? = null,
) {
    /** A file still needs bytes while the server has not got all of it. */
    val needsBytes: Boolean get() = status == "pending" || status == "uploading"
}

/** [status]: open, completing, complete, partial, failed, aborted, expired. [scan]: pending, running, done, failed. */
@Serializable
data class UploadSession(
    val id: String,
    val libraryId: String = "",
    val status: String = "open",
    val chunkBytes: Long = 0,
    val declaredBytes: Long = 0,
    val createdAt: Long = 0,
    val updatedAt: Long = 0,
    val expiresAt: Long = 0,
    val hints: UploadHints = UploadHints(),
    val scan: String? = null,
    val files: List<UploadFile> = emptyList(),
    val maxParallelParts: Int? = null,
) {
    val isOpen: Boolean get() = status == "open"
    val isTerminal: Boolean get() = status !in setOf("open", "completing")
}

@Serializable
data class UploadSessionResponse(val upload: UploadSession)

@Serializable
data class UploadListResponse(val uploads: List<UploadSession> = emptyList())

@Serializable
data class UploadPartResponse(val part: Int = 0, val bytes: Long = 0)

@Serializable
data class UploadedGroup(
    val id: String,
    val libraryId: String = "",
    val folder: String = "",
    val title: String = "",
    val itemId: String? = null,
    val files: Int = 0,
    val bytes: Long = 0,
    val uploadedAt: Long = 0,
    val uploader: PersonRefLite? = null,
    val canDelete: Boolean = false,
)

@Serializable
data class PersonRefLite(val id: String = "", val name: String = "")

@Serializable
data class UploadedListResponse(val groups: List<UploadedGroup> = emptyList(), val total: Int = 0)

@Serializable
data class UploadedFailure(val id: String = "", val code: String = "")

@Serializable
data class UploadedDeleteResponse(val deleted: Int = 0, val failed: List<UploadedFailure> = emptyList(), val freedBytes: Long = 0)

@Serializable
data class DriveSource(val type: String = "gdrive", val connectionId: String, val folder: String? = null)

@Serializable
data class CreateLibraryRequest(val name: String, val kind: String, val source: DriveSource? = null, val bookLayout: String? = null)

@Serializable
data class UserLibrary(
    val id: String,
    val name: String,
    val kind: String = "music",
    val role: String = "library_admin",
    val canDownload: Boolean = true,
    val canUpload: Boolean = true,
    val owned: Boolean = true,
    val bookLayout: String? = null,
)

@Serializable
data class CreateLibraryResponse(val library: UserLibrary)

@Serializable
data class AdminUploadUser(val id: String = "", val username: String = "")

@Serializable
data class AdminUploadSession(
    val id: String,
    val libraryId: String = "",
    val libraryName: String = "",
    val status: String = "open",
    val declaredBytes: Long = 0,
    val updatedAt: Long = 0,
    val user: AdminUploadUser = AdminUploadUser(),
    val files: List<UploadFile> = emptyList(),
)

@Serializable
data class AdminUploadsResponse(
    val readOnly: Boolean = false,
    val enabled: Boolean = true,
    val lifecycle: String = "unknown",
    val uploads: List<AdminUploadSession> = emptyList(),
)
