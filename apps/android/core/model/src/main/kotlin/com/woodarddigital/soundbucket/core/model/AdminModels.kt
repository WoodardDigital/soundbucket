package com.woodarddigital.soundbucket.core.model

import kotlinx.serialization.Serializable

/** Server admin wire types (`/api/admin/...`, library removal and purge). Optional fields stay optional for older servers. */

@Serializable
data class AdminUser(
    val id: String,
    val username: String,
    val displayName: String? = null,
    val adminLabel: String? = null,
    val isAdmin: Boolean = false,
    val disabled: Boolean = false,
    val totpEnabled: Boolean = false,
    val createdAt: Long = 0,
    val maxLibraries: Int? = null,
    val maxStorageBytes: Long? = null,
    val usedBytes: Long? = null,
    val ownedLibraries: Int? = null,
    val canUseDrive: Boolean? = null,
    val maxDriveLibraries: Int? = null,
    val driveLibraries: Int? = null,
    val musicRequests: String? = null,
    val musicRequestsPerDay: Int? = null,
    /** Every passkey of the user, other hosts' included; absent on servers older than passkeys. */
    val passkeyCount: Int? = null,
) {
    /** What the list calls the account: the private label, else the display name, else the username. */
    val shownName: String get() = adminLabel?.takeIf { it.isNotBlank() } ?: displayName?.takeIf { it.isNotBlank() } ?: username
}

@Serializable
data class AdminUsersResponse(val users: List<AdminUser> = emptyList())

@Serializable
data class AdminUserResponse(val user: AdminUser)

@Serializable
data class CreateAdminUserRequest(
    val username: String,
    val password: String,
    val displayName: String? = null,
    val isAdmin: Boolean = false,
    /** Step-up proof, needed when [isAdmin] is true (see `StepUp.kt`). */
    val currentPassword: String? = null,
    val totpCode: String? = null,
    val passkey: PasskeyProofBody? = null,
) {
    override fun toString() = "CreateAdminUserRequest(redacted)"
}

/**
 * The step-up proof fields any step-up action accepts. All null sends `{}`, which makes the server ask. A [passkey] proof
 * replaces the password and the code.
 */
@Serializable
data class StepUpFields(val currentPassword: String? = null, val totpCode: String? = null, val passkey: PasskeyProofBody? = null) {
    override fun toString() = "StepUpFields(redacted)"
}

/** `POST /api/libraries/:id/purge`: the library's name as the admin typed it. The server ignores it until it asks for it. */
@Serializable
data class PurgeRequest(val confirmName: String)

/** `url` is set when the server knows its public URL, otherwise only the bare `code`. */
@Serializable
data class LinkResponse(val url: String? = null, val code: String? = null, val expiresAt: Long = 0, val id: String? = null)

@Serializable
data class RevokedResponse(val revoked: Int = 0)

@Serializable
data class InviteGrant(val libraryId: String, val role: String = "listener", val canDownload: Boolean = true, val canUpload: Boolean? = null)

/** `status` is `ok`, `expired`, `revoked` or `used_up`. */
@Serializable
data class AdminInvite(
    val id: String,
    val status: String = "ok",
    val expiresAt: Long = 0,
    val grants: List<InviteGrant> = emptyList(),
    val makeAdmin: Boolean = false,
    val maxLibraries: Int? = null,
    val maxStorageBytes: Long? = null,
    val canUseDrive: Boolean? = null,
    val maxDriveLibraries: Int? = null,
    val note: String? = null,
)

@Serializable
data class AdminInvitesResponse(val invites: List<AdminInvite> = emptyList())

@Serializable
data class CreateInviteRequest(
    val expiresInHours: Int,
    val grants: List<InviteGrant> = emptyList(),
    val maxLibraries: Int? = null,
    val maxStorageBytes: Long? = null,
    val canUseDrive: Boolean? = null,
    val maxDriveLibraries: Int? = null,
    val musicRequests: String? = null,
    val musicRequestsPerDay: Int? = null,
    /** Making an admin needs a step-up proof. */
    val makeAdmin: Boolean? = null,
    val currentPassword: String? = null,
    val totpCode: String? = null,
    val passkey: PasskeyProofBody? = null,
) {
    override fun toString() = "CreateInviteRequest(redacted)"
}

@Serializable
data class PurgeCount(val objects: Long = 0, val bytes: Long = 0)

@Serializable
data class PurgeState(
    val state: String = "running",
    val jobId: String = "",
    val total: PurgeCount = PurgeCount(),
    val deleted: PurgeCount = PurgeCount(),
    val remaining: PurgeCount = PurgeCount(),
    val failedObjects: Int = 0,
    val error: String? = null,
)

@Serializable
data class PurgeProgress(
    val jobId: String = "",
    val libraryId: String = "",
    val libraryName: String = "",
    val state: String = "running",
    val total: PurgeCount = PurgeCount(),
    val deleted: PurgeCount = PurgeCount(),
    val remaining: PurgeCount = PurgeCount(),
    val failedObjects: Int = 0,
    val error: String? = null,
)

@Serializable
data class PurgeResponse(val purge: PurgeProgress)

@Serializable
data class AdminLibraryOwner(val id: String, val username: String)

@Serializable
data class AdminLibrary(
    val id: String,
    val name: String,
    val kind: String,
    val prefix: String = "",
    val owner: AdminLibraryOwner? = null,
    val purge: PurgeState? = null,
    /** `folders` (default, also for older servers) or `sermons` (every audio file is its own book). */
    val bookLayout: String = "folders",
)

@Serializable
data class AdminLibrariesResponse(val libraries: List<AdminLibrary> = emptyList())

@Serializable
data class AdminLibraryResponse(val library: AdminLibrary, val warnings: List<String> = emptyList())

@Serializable
data class CreateAdminLibraryRequest(val name: String, val kind: String, val prefix: String, val bookLayout: String? = null)

@Serializable
/** A rename sends only the name: a library's type is fixed at creation (the server answers 400 `kind_immutable` otherwise). */
data class RenameLibraryBody(val name: String)

@Serializable
data class DeleteLibraryResponse(val ok: Boolean = true, val warnings: List<String> = emptyList())

@Serializable
data class RemovalLibrary(val id: String, val name: String, val kind: String = "", val owned: Boolean = false)

@Serializable
data class RemovalPurge(
    val available: Boolean = false,
    val reason: String? = null,
    val objects: Long = 0,
    val bytes: Long = 0,
    val skipped: Long = 0,
    val uploadsActive: Int = 0,
)

@Serializable
data class LibraryRemoval(
    val library: RemovalLibrary,
    val purge: RemovalPurge = RemovalPurge(),
    val state: PurgeState? = null,
    val warnings: List<String> = emptyList(),
)

/** A row of `GET /api/libraries` (admin sees all): the numbers the admin Libraries list shows. */
@Serializable
data class LastScan(val at: Long = 0, val status: String = "")

@Serializable
data class LibraryListItem(val id: String, val name: String, val kind: String = "", val itemCount: Int = 0, val lastScan: LastScan? = null)

@Serializable
data class LibraryListResponse(val libraries: List<LibraryListItem> = emptyList())

@Serializable
data class ScanRunRef(val id: String = "", val status: String = "")

@Serializable
data class ScanStartResponse(val run: ScanRunRef = ScanRunRef(), val alreadyRunning: Boolean = false)

@Serializable
data class AdminGrant(
    val libraryId: String = "",
    val userId: String,
    val role: String = "listener",
    val canDownload: Boolean = true,
    val canUpload: Boolean? = null,
)

@Serializable
data class AdminGrantsResponse(val grants: List<AdminGrant> = emptyList())

@Serializable
data class AdminGrantResponse(val grant: AdminGrant)

@Serializable
data class GrantBody(val role: String, val canDownload: Boolean = true, val canUpload: Boolean = false)

@Serializable
data class AuditEvent(
    val id: Long,
    val at: Long = 0,
    val actorUserId: String? = null,
    val targetUserId: String? = null,
    val action: String = "",
    val ip: String? = null,
)

@Serializable
data class AuditResponse(val events: List<AuditEvent> = emptyList(), val nextBefore: Long? = null)

@Serializable
data class UsageBySource(
    val stream_proxied: Long = 0,
    val download: Long = 0,
    val podcast_proxy: Long = 0,
    val stream_estimated: Long = 0,
) {
    val measured: Long get() = stream_proxied + download + podcast_proxy
}

@Serializable
data class UsageTotals(
    val today: Long = 0,
    val last7d: Long = 0,
    val last30d: Long = 0,
    val allTime: Long = 0,
    val bySource: UsageBySource = UsageBySource(),
)

@Serializable
data class UsageDay(val day: String, val bytes: Long = 0)

@Serializable
data class UsageUser(
    val userId: String,
    val username: String,
    val adminLabel: String? = null,
    val today: Long = 0,
    val last7d: Long = 0,
    val last30d: Long = 0,
    val allTime: Long = 0,
    val bySource: UsageBySource = UsageBySource(),
)

@Serializable
data class AdminUsage(
    val generatedAt: Long = 0,
    val overall: UsageTotals = UsageTotals(),
    val daily: List<UsageDay> = emptyList(),
    val users: List<UsageUser> = emptyList(),
)

@Serializable
data class LidarrProfile(val name: String? = null, val ok: Boolean = false)

@Serializable
data class LidarrWebhook(val at: Long = 0, val event: String = "")

@Serializable
data class AdminLidarrStatus(
    val configured: Boolean = false,
    val reachable: Boolean = false,
    val version: String? = null,
    val rootFolderOk: Boolean = false,
    val qualityProfile: LidarrProfile = LidarrProfile(),
    val metadataProfile: LidarrProfile = LidarrProfile(),
    val error: String? = null,
    val lastWebhook: LidarrWebhook? = null,
    val webhookEnabled: Boolean? = null,
    val openRequests: Int = 0,
    val pendingApproval: Int = 0,
)
