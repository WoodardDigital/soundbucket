package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

/** Why uploads are off for a Drive library (`reason` is null when [available]). */
@Serializable
data class LibraryUploads(val available: Boolean = false, val reason: String? = null)

/**
 * A library the caller can see. Everything after [canUpload] is newer than A0 and optional so older fixtures parse.
 * [storageType] is `s3` or `gdrive` (absent = `s3`). The wire field `private` is [isPrivate].
 */
@Serializable
data class MeLibrary(
    val id: String,
    val name: String,
    val kind: String,
    val role: String,
    val canDownload: Boolean = false,
    val canUpload: Boolean? = null,
    val owned: Boolean? = null,
    val storageType: String? = null,
    @SerialName("private") val isPrivate: Boolean? = null,
    val sharedBy: String? = null,
    val uploads: LibraryUploads? = null,
    /** `folders` or `sermons` (legacy: sermon libraries are `kind = "sermon"` now); absent on older servers. */
    val bookLayout: String? = null,
) {
    /**
     * A sermons library: `kind == "sermon"`. A server that is not upgraded yet still sends the legacy pair
     * (`book` + `bookLayout "sermons"`), which counts too; an older server omitting `bookLayout` never has one.
     */
    val isSermons: Boolean get() = kind == "sermon" || (kind == "book" && bookLayout == "sermons")
}

/** Per-account default views and theme. Every key is optional (absent = the default). */
@Serializable
data class UserPreferences(
    val homeFilter: String? = null,
    val booksLibrary: String? = null,
    val musicLibrary: String? = null,
    val musicView: String? = null,
    val theme: String? = null,
    val classicScheme: String? = null,
    val musicAutoplay: Boolean? = null,
    /** Libraries this account switched off for itself (absent = none). Only affects this account's own views. */
    val hiddenLibraries: List<String>? = null,
)

/** The caller's upload allowance. [maxLibraries] and [maxStorageBytes] are null when unlimited. */
@Serializable
data class QuotaView(
    val maxLibraries: Int? = null,
    val ownedLibraries: Int = 0,
    val maxStorageBytes: Long? = null,
    val usedBytes: Long = 0,
    val unlimited: Boolean = false,
)

/** Whether this server accepts uploads at all. */
@Serializable
data class UploadsAvailability(
    val available: Boolean = false,
    val unavailableReason: String? = null,
    val canCreateLibraries: Boolean = false,
    val createUnavailableReason: String? = null,
    val chunkBytes: Long = 0,
    val maxFileBytes: Long = 0,
    val maxFiles: Int = 0,
)

/**
 * `GET /api/me`. [quota] is null in a restricted session. [drive] (Google Drive state) is kept raw until a screen
 * needs it.
 */
@Serializable
data class MeResponse(
    val id: String,
    val username: String,
    val displayName: String? = null,
    val isAdmin: Boolean = false,
    val totpEnabled: Boolean = false,
    val mfaSetupRequired: Boolean = false,
    /** The libraries this account listens to: reachable and not hidden. */
    val libraries: List<MeLibrary> = emptyList(),
    /** Reachable libraries the account hid for itself; absent on servers older than the hide switch. */
    val hiddenLibraries: List<MeLibrary> = emptyList(),
    val preferences: UserPreferences? = null,
    val quota: QuotaView? = null,
    val uploads: UploadsAvailability? = null,
    val drive: JsonElement? = null,
    /** `SB_PLAY_MIN_SECONDS` (S3). Absent on servers older than S3: the player then assumes the web's 30 s. */
    val playMinSeconds: Int? = null,
    /** Whether passkeys work on this server and how many this user has; absent on older servers. */
    val passkeys: MePasskeys? = null,
)
