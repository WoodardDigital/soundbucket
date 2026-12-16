package com.woodarddigital.soundbucket.drive

import com.woodarddigital.soundbucket.common.SERMONS_HELP
import com.woodarddigital.soundbucket.core.data.CONFIRM_EXPIRED
import com.woodarddigital.soundbucket.core.network.ApiException
import com.woodarddigital.soundbucket.core.network.managementMessage

/** Drive wording (the web's `drive/messages.ts`). */
fun modeName(mode: String): String = when (mode) {
    "byo" -> "My own Google app"
    "service_account" -> "Service account"
    "server" -> "Sign in with Google"
    else -> mode
}

fun statusLabel(status: String): String = when (status) {
    "connected" -> "Connected"
    "needs_reconnect" -> "Needs reconnecting"
    "revoked" -> "Revoked"
    else -> "Connecting"
}

fun scopeText(scope: String): String = when (scope) {
    "write" -> "Read and upload"
    "file" -> "Only files SoundBucket created"
    else -> "Read only"
}

fun uploadReasonText(reason: String?): String = when (reason) {
    "drive_disabled" -> "Google Drive is turned off on this server, so uploads are off."
    "drive_read_only" -> "Uploads to Google Drive are turned off on this server."
    "drive_needs_reconnect" -> "Google stopped the connection. Reconnect to upload."
    "drive_read_scope" -> "This connection can only read your Drive. Reconnect with \"Read and upload\" to upload."
    "service_account_needs_shared_drive" -> "Service accounts have no storage of their own. Use a Google Workspace Shared Drive."
    "folder_read_only" -> "The connected Google account can't add files to this folder."
    "drive_storage_full" -> "Your Google Drive storage is full. Free some space in Drive to upload."
    "file_scope_no_root" -> "The SoundBucket folder was removed from your Drive. Reconnect to create it again."
    else -> "Uploads aren't available for this library right now."
}

fun writeBlockedText(reason: String?): String? = when (reason) {
    null -> null
    "read_only_scope" -> "This connection is read-only, so uploads are off."
    "server_read_only" -> "Uploads to Google Drive are turned off on this server."
    "service_account_needs_shared_drive" -> "Service accounts have no storage of their own, so uploads need a Google Workspace Shared Drive."
    "folder_read_only" -> "The connected Google account can't add files to this folder."
    else -> "Uploads aren't available for this folder."
}

private const val DAY_MS = 86_400_000.0

fun reconnectText(cause: String?, connectedAt: Long?, failedAt: Long?): String = when (cause) {
    "client" -> "Your Google app was deleted or its secret changed. Enter the new client ID and secret."
    "secret_key_changed" -> "This server's secret key changed, so stored connections can't be read. Reconnect."
    "grant_revoked" -> {
        val days = if (connectedAt != null && failedAt != null) (failedAt - connectedAt) / DAY_MS else 0.0
        if (days in 6.5..7.5) {
            "Google stopped the connection. If you created the app yourself and it is still in Testing, Google ends connections after 7 days: set its publishing status to In production, then reconnect."
        } else {
            "Access was revoked or expired. Reconnect to continue."
        }
    }
    else -> "This connection needs to be reconnected."
}

/** The sentence for the failure part of a return link: `result=denied|error&reason=<code>`. */
fun returnFailureText(result: String, reason: String?): String = when (reason) {
    "oauth_denied" -> "You didn't allow SoundBucket to use Google Drive."
    "no_refresh_token" -> "Google didn't send a long-lived sign-in. Remove SoundBucket at Google Account, Security, Third-party access, then connect again."
    "oauth_state_invalid" -> "That sign-in link expired or was already used. Start again."
    "invalid_client" -> "Google didn't accept that client ID or secret."
    else -> if (result == "denied") "You didn't allow SoundBucket to use Google Drive." else "Google Drive couldn't be connected. Try again."
}

/** Failure of the confirm call: 400 `oauth_confirm_invalid` is its own sentence. */
fun Throwable.confirmMessage(): String = when {
    this is ApiException && status == 400 && (code == "oauth_confirm_invalid" || code == "oauth_state_invalid") -> CONFIRM_EXPIRED
    this is com.woodarddigital.soundbucket.core.data.DriveConfirmFailed -> returnFailureText("error", reason)
    else -> managementMessage()
}

/** One choice of the wizard's "Contains" row (the web's `kindOptions`). */
data class KindOption(val value: String, val label: String, val disabled: Boolean = false, val reason: String? = null, val help: String? = null)

const val PODCAST_HELP = "New episodes you choose to keep are saved into this folder in your Google Drive."

/** Why Podcasts is greyed out, from the folder check's write-blocked reason (the web's `podcastBlockedReason`). */
fun podcastBlockedReason(reason: String?): String = when (reason) {
    "server_read_only" -> "Podcasts need to save files to your Google Drive, and that is turned off on this server."
    "service_account_needs_shared_drive" -> "Podcasts need a Google Workspace Shared Drive when you connect with a service account."
    "read_only_scope" -> "Podcasts are saved into the folder, so SoundBucket needs permission to add files. Reconnect with uploads allowed."
    else -> "Podcasts are saved into the folder, so SoundBucket needs permission to add files there. Pick a folder you can write to."
}

/** Music, Audiobooks and Sermons always; Podcasts only when the server says `podcastAllowed` (shown disabled on false, left out on null). */
fun kindOptions(podcastAllowed: Boolean?, writeBlockedReason: String? = null): List<KindOption> = buildList {
    add(KindOption("music", "Music"))
    add(KindOption("book", "Audiobooks"))
    add(KindOption("sermon", "Sermons", help = SERMONS_HELP))
    when (podcastAllowed) {
        true -> add(KindOption("podcast", "Podcasts", help = PODCAST_HELP))
        false -> add(KindOption("podcast", "Podcasts", disabled = true, reason = podcastBlockedReason(writeBlockedReason)))
        null -> Unit
    }
}

/** The kind to create with: the choice, unless Podcasts is not allowed for this folder (then Music). */
fun effectiveKind(choice: String, podcastAllowed: Boolean?): String = if (choice == "podcast" && podcastAllowed != true) "music" else choice
