package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

/** Google Drive wire types (`/api/drive/...`, `/api/libraries/:id/drive`, owner grants). */

@Serializable
data class DriveServerApp(val available: Boolean = false, val scopeLevel: String = "file")

/** [modes] holds `byo`, `service_account` and `server`. */
@Serializable
data class DriveStatus(
    val enabled: Boolean = false,
    val canConnect: Boolean = false,
    val modes: List<String> = emptyList(),
    val serverApp: DriveServerApp? = null,
    val redirectUri: String? = null,
    val maxLibraries: Int? = null,
    val ownedLibraries: Int = 0,
    val readOnly: Boolean = false,
    val pickerAvailable: Boolean = false,
    /** The server has the folder browser (`GET /api/drive/connections/:id/folders`); false on an older server. */
    val browse: Boolean = false,
)

@Serializable
data class DriveLibraryRef(val id: String, val name: String = "")

/** [status]: pending, connected, needs_reconnect, revoked. */
@Serializable
data class DriveConnection(
    val id: String,
    val mode: String = "service_account",
    val label: String = "",
    val scopeLevel: String = "read",
    val status: String = "pending",
    val statusDetail: String? = null,
    val accountEmail: String? = null,
    val saEmail: String? = null,
    val connectedAt: Long? = null,
    val lastOkAt: Long? = null,
    val libraries: List<DriveLibraryRef> = emptyList(),
)

@Serializable
data class DriveConnectionsResponse(val connections: List<DriveConnection> = emptyList())

@Serializable
data class DriveConnectionResponse(val connection: DriveConnection)

/** Mode B sends [serviceAccountKey] (the JSON file as a string); modes A and C use the OAuth fields or nothing. */
@Serializable
data class CreateDriveConnectionRequest(
    val mode: String,
    val label: String? = null,
    val scopeLevel: String? = null,
    val clientId: String? = null,
    val clientSecret: String? = null,
    val serviceAccountKey: String? = null,
)

/** `client: "app"` asks the server to return to the app (`soundbucket://drive/connected`) instead of the web page. */
@Serializable
data class DriveAuthorizeRequest(val replaceAccount: Boolean = false, val client: String? = null)

@Serializable
data class DriveAuthorizeResponse(val authUrl: String)

@Serializable
data class DriveAffectedGrantee(val username: String = "")

@Serializable
data class DriveDisconnectResponse(
    val revoked: Boolean = false,
    val affectedLibraries: List<DriveLibraryRef> = emptyList(),
    val affectedGrantees: List<DriveAffectedGrantee> = emptyList(),
)

@Serializable
data class DriveFolderCheckRequest(val connectionId: String, val folder: String)

/** One row of the folder browser: a folder, or (on the Shared drives list) a Shared drive, whose id opens its root. */
@Serializable
data class DriveFolderEntry(val id: String, val name: String = "", val kind: String = "folder")

/** `GET /api/drive/connections/:id/folders`: [parent] is null for the Shared drives list. */
@Serializable
data class DriveFolderPage(
    val parent: DriveLibraryRef? = null,
    val entries: List<DriveFolderEntry> = emptyList(),
    val nextPageToken: String? = null,
    val sharedDrivesAvailable: Boolean = true,
)

@Serializable
data class DriveFolderCheck(
    val name: String = "",
    val driveType: String = "my",
    val writable: Boolean = false,
    val writeBlockedReason: String? = null,
    /** Newer servers only: true = a podcast library may be made here; null = an older server (do not offer Podcasts). */
    val podcastAllowed: Boolean? = null,
)

@Serializable
data class DriveLibraryStatus(
    val status: String = "connected",
    val statusDetail: String? = null,
    val accountEmail: String? = null,
    val rootName: String? = null,
    val scopeLevel: String = "read",
    val writable: Boolean = false,
    val writeBlockedReason: String? = null,
    val lastScanAt: Long? = null,
    val lastChangesAt: Long? = null,
    val nodes: Int = 0,
)

@Serializable
data class LibraryGrant(
    val userId: String,
    val username: String = "",
    val role: String = "listener",
    val canDownload: Boolean = true,
    val canUpload: Boolean = false,
    val createdAt: Long = 0,
)

@Serializable
data class LibraryGrantsResponse(val grants: List<LibraryGrant> = emptyList(), val allowSharedUploads: Boolean = false)

@Serializable
data class LibraryGrantResponse(val grant: LibraryGrant)

@Serializable
data class ShareBody(val canDownload: Boolean = true, val canUpload: Boolean = false)

@Serializable
data class ScanBody(val full: Boolean? = null)

/** Body of `POST /api/drive/connections/:id/confirm`. Never logged. */
@Serializable
data class DriveConfirmRequest(val code: String) {
    override fun toString(): String = "DriveConfirmRequest(code=<redacted>)"
}

/** 200 from confirm: `result` is `ok` (with the connection) or `error` (with a `reason`, shown to the person). */
@Serializable
data class DriveConfirmResponse(
    val result: String = "ok",
    val reason: String? = null,
    val reconnected: Boolean = false,
    val replacedAccount: Boolean = false,
    val connection: DriveConnection? = null,
)
