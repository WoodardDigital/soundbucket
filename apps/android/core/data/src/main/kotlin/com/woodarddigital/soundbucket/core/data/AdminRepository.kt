package com.woodarddigital.soundbucket.core.data

import com.woodarddigital.soundbucket.core.model.AdminGrant
import com.woodarddigital.soundbucket.core.model.AdminInvite
import com.woodarddigital.soundbucket.core.model.AdminLibrary
import com.woodarddigital.soundbucket.core.model.AdminUser
import com.woodarddigital.soundbucket.core.model.AdminUploadsResponse
import com.woodarddigital.soundbucket.core.model.AdminUsage
import com.woodarddigital.soundbucket.core.model.AdminLidarrStatus
import com.woodarddigital.soundbucket.core.model.AuditResponse
import com.woodarddigital.soundbucket.core.model.CreateAdminLibraryRequest
import com.woodarddigital.soundbucket.core.model.CreateAdminUserRequest
import com.woodarddigital.soundbucket.core.model.CreateInviteRequest
import com.woodarddigital.soundbucket.core.model.GrantBody
import com.woodarddigital.soundbucket.core.model.LibraryListItem
import com.woodarddigital.soundbucket.core.model.LibraryRemoval
import com.woodarddigital.soundbucket.core.model.PurgeProgress
import com.woodarddigital.soundbucket.core.model.PurgeRequest
import com.woodarddigital.soundbucket.core.model.RenameLibraryBody
import com.woodarddigital.soundbucket.core.model.ScanBody
import com.woodarddigital.soundbucket.core.network.AdminApi
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.ClientSettings
import com.woodarddigital.soundbucket.core.network.asBase
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Everything the Admin screens load at once: the Users tab, the Libraries section and the Invites tab. */
data class AdminOverview(
    val users: List<AdminUser>,
    val libraries: List<AdminLibrary>,
    val invites: List<AdminInvite>,
    val grants: Map<String, List<AdminGrant>>,
    val libraryStats: Map<String, LibraryListItem>,
)

/** A link to give someone: share [url], or [code] alone when the server does not know its public address. */
data class ShareLink(val url: String, val code: String?, val expiresAt: Long)

/** Server-admin routes (`/api/admin/...` and the library removal routes). Every call throws [ApiException]; 403 `admin_required` for non-admins. */
@Singleton
class AdminRepository @Inject constructor(
    private val api: AdminApi,
    private val settings: ClientSettings,
) {
    suspend fun overview(): AdminOverview {
        val users = api.users().users
        val libraries = api.libraries().libraries
        val invites = api.invites().invites
        val grants = libraries.associate { it.id to api.grants(it.id).grants }
        val stats = runCatching { api.libraryList().libraries.associateBy { it.id } }.getOrDefault(emptyMap())
        return AdminOverview(users, libraries, invites, grants, stats)
    }

    /** [fields] hold only the keys to change; `null` values clear (`adminLabel`, `maxDriveLibraries`, `musicRequestsPerDay`). */
    suspend fun updateUser(id: String, fields: Map<String, Any?>, proof: StepUpProof? = null): AdminUser {
        // Promoting to admin (`isAdmin` true) needs a step-up proof; it rides in the same body.
        val body = fields.mapValues { (k, v) -> jsonOf(k, v) } + proof.toFields().let { f ->
            listOfNotNull(
                f.currentPassword?.let { "currentPassword" to JsonPrimitive(it) },
                f.totpCode?.let { "totpCode" to JsonPrimitive(it) },
                f.passkey?.let { "passkey" to JsonObject(mapOf("ceremony" to JsonPrimitive(it.ceremony), "response" to it.response)) },
            )
        }
        return api.updateUser(id, JsonObject(body)).user
    }

    /** Making an admin (`isAdmin` true) needs a step-up [proof]. */
    suspend fun createUser(username: String, password: String, displayName: String?, isAdmin: Boolean, proof: StepUpProof? = null): AdminUser {
        val f = proof.toFields()
        return api.createUser(
            CreateAdminUserRequest(username.trim(), password, displayName?.trim()?.ifEmpty { null }, isAdmin, f.currentPassword, f.totpCode, f.passkey),
        ).user
    }

    /** Needs a step-up [proof] (403 `step_up_required` without it); 403 `self_target_refused` for the caller's own id. */
    suspend fun resetPassword(userId: String, proof: StepUpProof? = null): ShareLink {
        val r = api.resetPassword(userId, proof.toFields())
        return link("reset", r.url, r.code, r.expiresAt)
    }

    /** Same step-up and self rules as [resetPassword]. */
    suspend fun resetTotp(userId: String, proof: StepUpProof? = null) {
        api.resetTotp(userId, proof.toFields())
    }

    suspend fun revokeSessions(userId: String): Int = api.revokeSessions(userId).revoked

    /** `makeAdmin` on [request] needs a step-up [proof]. */
    suspend fun createInvite(request: CreateInviteRequest, proof: StepUpProof? = null): ShareLink {
        val f = proof.toFields()
        val r = api.createInvite(request.copy(currentPassword = f.currentPassword, totpCode = f.totpCode, passkey = f.passkey))
        return link("invite", r.url, r.code, r.expiresAt)
    }

    suspend fun revokeInvite(id: String) {
        api.revokeInvite(id)
    }

    /** [kind] is the library's type for good: `book`, `sermon`, `music` or `podcast`. */
    suspend fun createLibrary(name: String, kind: String, prefix: String): List<String> =
        api.createLibrary(CreateAdminLibraryRequest(name.trim(), kind, prefix.trim())).warnings

    suspend fun renameLibrary(id: String, name: String) {
        api.renameLibrary(id, RenameLibraryBody(name.trim()))
    }

    suspend fun removal(id: String): LibraryRemoval = api.removal(id)

    /** "Remove from SoundBucket": database rows only. */
    suspend fun removeLibrary(id: String): List<String> = api.deleteLibrary(id).warnings

    /** "Delete files too": starts the purge job; poll [purgeJob]. [confirmName] is the library's name as the admin typed it. */
    suspend fun startPurge(id: String, confirmName: String): PurgeProgress = api.purge(id, PurgeRequest(confirmName)).purge

    suspend fun purgeJob(jobId: String): PurgeProgress = api.purgeJob(jobId).purge

    /** Returns true when a scan was started, false when one was already running. `full` re-reads every file. */
    suspend fun scan(id: String, full: Boolean = false): Boolean =
        !api.scan(id, ScanBody(if (full) true else null)).alreadyRunning

    suspend fun setGrant(libraryId: String, userId: String, role: String, canDownload: Boolean, canUpload: Boolean): AdminGrant =
        api.setGrant(libraryId, userId, GrantBody(role, canDownload, canUpload)).grant

    suspend fun removeGrant(libraryId: String, userId: String) {
        api.removeGrant(libraryId, userId)
    }

    suspend fun audit(action: String?, targetUserId: String?, before: Long?): AuditResponse =
        api.audit(limit = AUDIT_PAGE, before = before, action = action, targetUserId = targetUserId)

    suspend fun usage(): AdminUsage = api.usage()

    suspend fun uploads(): AdminUploadsResponse = api.uploads()

    suspend fun abortUpload(id: String) = api.abortUpload(id)

    /** Null when the request routes are not mounted (404): the Requests tab then stays hidden. */
    suspend fun lidarr(): AdminLidarrStatus? = try {
        api.lidarr()
    } catch (e: CancellationException) {
        throw e
    } catch (e: ApiException) {
        if (e.status == 404) null else throw e
    }

    private suspend fun link(kind: String, url: String?, code: String?, expiresAt: Long): ShareLink {
        val shown = url ?: code?.let { c -> settings.currentServer()?.asBase()?.let { "$it/$kind/$c" } ?: c } ?: ""
        return ShareLink(shown, code ?: shown.substringAfterLast('/'), expiresAt)
    }

    private fun jsonOf(key: String, v: Any?): JsonElement = when (v) {
        null -> JsonNull
        is Boolean -> JsonPrimitive(v)
        is Number -> JsonPrimitive(v)
        is String -> JsonPrimitive(v)
        else -> error("unsupported value for $key")
    }

    companion object {
        const val AUDIT_PAGE = 50

        /** Every audit action name (docs/API.md "Audit log"), for the filter. */
        val AUDIT_ACTIONS = listOf(
            "login.ok", "login.fail", "mfa.ok", "mfa.fail", "logout", "setup", "password.change", "password.reset",
            "password.reset.create", "totp.begin", "totp.enrol", "totp.disable", "totp.reset", "recovery.use",
            "recovery.regenerate", "session.revoke", "user.create", "user.update", "user.disable", "user.enable",
            "invite.create", "invite.accept", "invite.revoke", "library.create", "library.update", "library.delete",
            "grant.set", "grant.remove", "rate_limit", "stepup.ok", "stepup.fail", "passkey.add", "passkey.rename", "passkey.remove",
            "passkey.counter_regression", "podcast.add", "podcast.update", "podcast.remove", "episode.pin",
        )
    }
}
