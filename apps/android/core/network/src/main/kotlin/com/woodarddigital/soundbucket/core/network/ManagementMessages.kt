package com.woodarddigital.soundbucket.core.network

/**
 * Sentences for the upload, Drive, admin and library codes (the web's `messages.ts` and `drive/messages.ts`), then the
 * shared ones from [userMessage]. Never shows a raw error code.
 */
fun Throwable.managementMessage(ctx: ErrorContext = ErrorContext.Generic): String {
    val err = this as? ApiException ?: return userMessage(ctx)
    if (err.isNetwork || err.status == 429) return userMessage(ctx)
    return when (err.code) {
        "storage_read_only" -> "This server's storage is read-only, so uploads and library changes are off."
        "uploads_disabled" -> "Uploads have been turned off by an admin."
        "user_libraries_disabled" -> "Creating your own libraries isn't set up on this server."
        "library_limit" -> "You've reached the number of libraries you can create."
        "upload_limit" -> "You have too many unfinished uploads. Finish or discard one first."
        "upload_forbidden" -> "You can't upload to that library."
        "quota_exceeded" -> "Not enough storage allowance."
        "part_too_large", "bad_part_size" -> "A piece of the file had the wrong size. Choose the file again."
        "unsupported_type" -> "That file type can't be uploaded here."
        "unsupported_library_kind" -> "Podcast libraries can't take uploads."
        "too_many_parts" -> "That file is too large to upload."
        "too_many_files" -> "Too many files in one upload."
        "file_too_large" -> "That file is larger than the upload limit."
        "upload_stalled" -> "The upload stalled. Retry to continue."
        "too_many_uploads" -> "Too many uploads at once. Trying again shortly."
        "part_corrupt", "storage_error" -> "The storage service had a problem. Retry to continue."
        "upload_closed", "file_closed" -> "That upload is already finished or closed."
        "library_purging" -> "That library is being deleted."
        "kind_immutable" -> "A library's type is chosen when it is created and can't be changed. Create a new library of the other type instead."
        "name_taken" -> "A library with that name already exists."
        "invalid_name" -> "Name must be 1 to 100 characters."
        "invalid_prefix" -> "That bucket folder isn't valid. Use a path like books/classics/ with no leading slash."
        "prefix_overlap" -> "Another library already uses that bucket folder."
        "library_in_use" -> "This podcast library has shows. Rename it, or remove the shows first."
        "purge_in_progress" -> "Files are already being deleted from that library."
        "purge_forbidden", "admin_required" -> "Only an admin can do that."
        "purge_uploads_active" -> "Finish or cancel the uploads into this library first."
        "purge_prefix_overlap", "purge_not_writable" -> "This library's files can't be deleted from here."
        // Step-up (an admin action that needs the password again) and recovery codes
        "step_up_required" -> "Confirm with your password to do this."
        "step_up_failed" -> "Wrong password or code"
        "self_target_refused" -> "That's your own account. Change your password or two-factor from your Account screen instead."
        "totp_not_enabled" -> "Two-factor isn't turned on for your account."
        "last_admin" -> "That would leave no active admin."
        "user_not_found" -> "No user has that exact username."
        "library_not_found" -> "That library no longer exists."
        "invite_not_found" -> "That invite no longer exists."
        "unknown_library" -> "One of the libraries doesn't exist any more."
        // Customizable Home
        "invalid_layout" -> "Home couldn't be saved. Check the row names and try again."
        "row_full" -> "That row is full."
        "layout_full" -> "Home has no room for another row."
        "row_not_found" -> "That row no longer exists. Open Customize and try again."
        // Google Drive
        "drive_disabled" -> "Google Drive is turned off on this server."
        "drive_mode_unavailable" -> "That way of connecting isn't turned on on this server. Pick another."
        "drive_not_allowed" -> "An administrator has not enabled Google Drive for your account."
        "drive_limit" -> "You've reached the number of Google Drive libraries you can create."
        "drive_needs_reconnect" -> "This connection needs to be reconnected."
        "drive_scope_insufficient" -> "Google granted less access than SoundBucket asked for. Reconnect and tick the Drive permission."
        "drive_podcast_needs_write" ->
            "Podcasts are saved into the folder, so SoundBucket needs permission to add files there. Reconnect with uploads allowed, or pick a folder you can write to."
        "drive_read_only" -> "Saving to Google Drive is turned off on this server."
        "drive_owner_only" -> "Only the person who owns this Google Drive library can change what's saved in it. You can still follow and play."
        "storage_full" -> "Your Google Drive is full. Free some space in Drive, then try again."
        "drive_write_unavailable" -> "Uploads aren't available for this library right now."
        "part_out_of_order", "upload_restart" -> "The upload was interrupted and is being resumed."
        "invalid_service_account_key" -> "That file isn't a service account key. Choose the .json file Google gave you."
        "invalid_client" -> "Google didn't accept that client ID or secret. Check both and try again."
        // The server says which folder problem it is ("Choose a folder.", "That folder was not found, or this connection
        // cannot see it.", ...); an old server or a body without a message falls back to the link wording.
        "drive_folder_invalid" -> err.serverSentence() ?: "That doesn't look like a Google Drive folder link."
        "drive_browse_unavailable" -> "This way of signing in can't show your folders. Paste a folder link instead."
        "drive_not_connected" -> "Google Drive isn't connected yet. Finish signing in with Google first."
        "drive_folder_not_allowed" -> "SoundBucket can't use that folder. Choose a folder in your own Drive."
        "oauth_state_invalid" -> "That sign-in link expired or was already used. Start again."
        "no_refresh_token" ->
            "Google didn't send a long-lived sign-in. Remove SoundBucket at Google Account, Security, Third-party access, then connect again."
        "oauth_denied" -> "You didn't allow SoundBucket to use Google Drive."
        "too_many_streams" -> "Too many listens at once. Stop one and try again."
        "drive_rate_limited" -> "Google Drive is busy. Trying again shortly."
        "drive_download_quota" -> "Google Drive's daily download limit has been reached. Try again tomorrow."
        "library_unavailable" -> "This library is unavailable right now."
        "drive_upstream_error" -> "Google Drive had a problem. Try again in a moment."
        "drive_revoked" -> "Google Drive access was revoked. Reconnect to continue."
        "totp_required" -> "Your server requires two-factor, so it can't be turned off."
        // Passkeys
        "invalid_passkey" -> "That passkey didn't work. Try again, or use your password."
        "no_passkeys" -> "You have no passkey that works here. Use your password."
        "passkey_limit" -> "You have 10 passkeys, the most allowed."
        "passkey_exists" -> "This phone or password manager already has a passkey for your account."
        "passkey_verification_failed" -> "That passkey can't be used. It must be able to check a PIN, fingerprint, face or screen lock."
        "passkey_not_found" -> "That passkey no longer exists."
        "passkeys_unavailable" -> "Passkeys aren't available on this server."
        // The registration ceremony is single use and lives 5 minutes (a 400 here, never a 401).
        "invalid_challenge" -> if (err.status == 400) "That took too long. Try again." else userMessage(ctx)
        SOURCE_UNREADABLE -> "The file couldn't be read. Choose it again."
        else -> userMessage(ctx)
    }
}

/**
 * The server's own sentence for an error whose message is written for people (`drive_folder_invalid`). Null when the
 * body had no message ([ApiException.fromResponse] then puts `http <status>` there) or it is not a plain sentence.
 */
internal fun ApiException.serverSentence(): String? {
    val m = message?.trim().orEmpty()
    if (m.isEmpty() || m.length > 200 || m == "http $status" || !m.first().isUpperCase() || !m.endsWith(".")) return null
    return m
}

/** What a failed upload part means for the upload as a whole. */
enum class PartFailure { Retry, Wait, Fatal, FileFailed, SignIn, Refetch }

/** Web retry policy (queue.svelte.ts): network and 5xx/408/`part_corrupt` retry with backoff; 429 waits; the rest end the file. */
fun ApiException.partFailure(): PartFailure = when {
    code == SOURCE_UNREADABLE -> PartFailure.FileFailed
    isNetwork -> PartFailure.Retry
    status == 401 -> PartFailure.SignIn
    status == 429 || code == "too_many_uploads" -> PartFailure.Wait
    status == 408 || status >= 500 || code == "part_corrupt" || code == "storage_error" || code == "upload_stalled" -> PartFailure.Retry
    status == 409 && (code == "part_out_of_order" || code == "upload_restart") -> PartFailure.Refetch
    status == 409 && code == "storage_read_only" -> PartFailure.Fatal
    else -> PartFailure.FileFailed
}
