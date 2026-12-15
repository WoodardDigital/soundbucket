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
import com.woodarddigital.soundbucket.core.model.RenameLibraryBody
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
    suspend fun updateUser(id: String, fields: Map<String, Any?>): AdminUser =
        api.updateUser(id, JsonObject(fields.mapValues { (k, v) -> jsonOf(k, v) })).user

    suspend fun createUser(username: String, password: String, displayName: String?, isAdmin: Boolean): AdminUser =
        api.createUser(CreateAdminUserRequest(username.trim(), password, displayName?.trim()?.ifEmpty { null }, isAdmin)).user

    suspend fun resetPassword(userId: String): ShareLink {
        val r = api.resetPassword(userId)
        return link("reset", r.url, r.code, r.expiresAt)
    }

    suspend fun resetTotp(userId: String) {
        api.resetTotp(userId)
    }

    suspend fun revokeSessions(userId: String): Int = api.revokeSessions(userId).revoked

    suspend fun createInvite(request: CreateInviteRequest): ShareLink {
        val r = api.createInvite(request)
        return link("invite", r.url, r.code, r.expiresAt)
    }

    suspend fun revokeInvite(id: String) {
        api.revokeInvite(id)
    }

    suspend fun createLibrary(name: String, kind: String, prefix: String, sermons: Boolean = false): List<String> =
        api.createLibrary(CreateAdminLibraryRequest(name.trim(), kind, prefix.trim(), if (kind == "book" && sermons) "sermons" else null)).warnings

    /** Switching regroups the files into different books; the server queues a full scan. */
    suspend fun setBookLayout(id: String, sermons: Boolean) {
        api.renameLibrary(id, RenameLibraryBody(bookLayout = if (sermons) "sermons" else "folders"))
    }

    suspend fun renameLibrary(id: String, name: String) {
        api.renameLibrary(id, RenameLibraryBody(name.trim()))
    }

    suspend fun removal(id: String): LibraryRemoval = api.removal(id)

    /** "Remove from SoundBucket": database rows only. */
    suspend fun removeLibrary(id: String): List<String> = api.deleteLibrary(id).warnings

    /** "Delete files too": starts the purge job; poll [purgeJob]. */
    suspend fun startPurge(id: String): PurgeProgress = api.purge(id).purge

    suspend fun purgeJob(jobId: String): PurgeProgress = api.purgeJob(jobId).purge

    /** Returns true when a scan was started, false when one was already running. */
    suspend fun scan(id: String): Boolean = !api.scan(id).alreadyRunning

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
            "grant.set", "grant.remove", "rate_limit", "podcast.add", "podcast.update", "podcast.remove", "episode.pin",
        )
    }
}
