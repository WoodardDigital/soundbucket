/**
 * Google Drive wording: every 6a.13 error code, every reason the server gives for "can't upload"
 * (6a.10) and the reconnect causes (6b.4), as plain sentences. Never a raw code in the UI.
 */
import { ApiError } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";

export const DRIVE_UPLOAD_REASONS = [
  "drive_disabled",
  "drive_read_only",
  "drive_needs_reconnect",
  "drive_read_scope",
  "service_account_needs_shared_drive",
  "folder_read_only",
  "drive_storage_full",
  "file_scope_no_root",
] as const;
export type DriveUploadReason = (typeof DRIVE_UPLOAD_REASONS)[number];

export const DRIVE_WRITE_BLOCKED_REASONS = [
  "read_only_scope",
  "server_read_only",
  "service_account_needs_shared_drive",
  "folder_read_only",
] as const;
export type DriveWriteBlockedReason = (typeof DRIVE_WRITE_BLOCKED_REASONS)[number];

export type DriveReconnectCause = "grant_revoked" | "client" | "secret_key_changed";

/** Upload-unavailable sentences (the Upload screen's reason panel and the library's uploads line). */
export const UPLOAD_REASON_TEXT: Record<DriveUploadReason, string> = {
  drive_disabled: "Google Drive is turned off on this server, so uploads are off.",
  drive_read_only: "Uploads to Google Drive are turned off on this server.",
  drive_needs_reconnect: "Google stopped the connection. Reconnect to upload.",
  drive_read_scope:
    "This connection can only read your Drive. Reconnect with “Read and upload” to upload.",
  service_account_needs_shared_drive:
    "Service accounts have no storage of their own. Use a Google Workspace Shared Drive: see how.",
  folder_read_only: "The connected Google account can't add files to this folder.",
  drive_storage_full: "Your Google Drive storage is full. Free some space in Drive to upload.",
  file_scope_no_root:
    "The SoundBucket folder was removed from your Drive. Reconnect to create it again.",
};

/** Wizard/folder-check sentences for `writeBlockedReason` (6a.4). */
export const WRITE_BLOCKED_TEXT: Record<DriveWriteBlockedReason, string> = {
  read_only_scope: "This connection is read-only, so uploads are off.",
  server_read_only: "Uploads to Google Drive are turned off on this server.",
  service_account_needs_shared_drive:
    "Service accounts have no storage of their own, so uploads need a Google Workspace Shared Drive.",
  folder_read_only: "The connected Google account can't add files to this folder.",
};

/** Why Podcasts can't be chosen for a folder (wizard) and what a refused create says. */
export const PODCAST_NEEDS_WRITE_TEXT =
  "Podcasts are saved into the folder, so SoundBucket needs permission to add files there. Reconnect with uploads allowed, or pick a folder you can write to.";
export const DRIVE_FULL_TEXT =
  "Your Google Drive is full. Free some space in Drive, then try again.";
export const PODCAST_HELP_TEXT =
  "New episodes you choose to keep are saved into this folder in your Google Drive.";

/** The one-line action for an upload reason, or null when there is no button to show. */
export function uploadReasonAction(
  reason: string | null | undefined,
): "reconnect" | "shared_drive" | null {
  switch (reason) {
    case "drive_needs_reconnect":
    case "drive_read_scope":
    case "file_scope_no_root":
      return "reconnect";
    case "service_account_needs_shared_drive":
      return "shared_drive";
    default:
      return null;
  }
}

/** Reason text for upload unavailability; unknown reasons get the generic sentence. */
export function uploadReasonText(reason: string | null | undefined): string {
  if (reason && (DRIVE_UPLOAD_REASONS as readonly string[]).includes(reason)) {
    return UPLOAD_REASON_TEXT[reason as DriveUploadReason];
  }
  return "Uploads aren't available for this library right now.";
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Reconnect text for the cause (6b.4). For `grant_revoked` the 7-day Testing-mode hint is shown
 * only when the failure happened 6.5 to 7.5 days after connecting; otherwise the short text.
 */
export function reconnectText(
  cause: string | null | undefined,
  connectedAt?: number | null,
  failedAt?: number | null,
): string {
  switch (cause) {
    case "client":
      return "Your Google app was deleted or its secret changed. Enter the new client ID and secret.";
    case "secret_key_changed":
      return "This server's secret key changed, so stored connections can't be read. Reconnect.";
    case "grant_revoked": {
      if (connectedAt && failedAt) {
        const days = (failedAt - connectedAt) / DAY_MS;
        if (days >= 6.5 && days <= 7.5) {
          return "Google stopped the connection. If you created the app yourself and it is still in Testing, Google ends connections after 7 days: open the Google Auth platform, go to Audience and set it to In production, then reconnect.";
        }
      }
      return "Access was revoked or expired. Reconnect to continue.";
    }
    default:
      return "This connection needs to be reconnected.";
  }
}

/** Sentences for the 6a.13 Drive error codes, or null when the error is not a Drive one. */
export function driveErrorMessage(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.isNetwork) return null;
  const details = (err.details ?? {}) as { reason?: unknown };
  const reason = typeof details.reason === "string" ? details.reason : "";
  switch (err.code) {
    case "drive_disabled":
      return "Google Drive is turned off on this server.";
    case "drive_mode_unavailable":
      return "That way of connecting isn't turned on on this server. Pick another.";
    case "drive_not_allowed":
      return "An administrator has not enabled Google Drive for your account.";
    case "drive_limit":
      return "You've reached the number of Google Drive libraries you can create.";
    case "drive_needs_reconnect":
      return reconnectText(reason);
    case "drive_scope_insufficient":
      return "Google granted less access than SoundBucket asked for. Reconnect and tick the Drive permission.";
    case "drive_write_unavailable":
      return uploadReasonText(reason);
    case "part_out_of_order":
    case "upload_restart":
      return "The upload was interrupted and is being resumed.";
    case "invalid_service_account_key":
      return "That file isn't a service account key. Choose the .json file Google gave you.";
    case "invalid_client":
      return "Google didn't accept that client ID or secret. Check both and try again.";
    case "drive_folder_invalid":
      return "That doesn't look like a Google Drive folder link.";
    case "drive_folder_not_allowed":
      return "SoundBucket can't use that folder. Choose a folder in your own Drive.";
    case "drive_browse_unavailable":
      return "This way of signing in can't show your folders. Paste a folder link instead.";
    case "drive_podcast_needs_write":
      return PODCAST_NEEDS_WRITE_TEXT;
    case "drive_read_only":
      return "Saving to Google Drive is turned off on this server.";
    case "drive_owner_only":
      return "Only the person who owns this Google Drive library can change what's saved in it. You can still follow and play.";
    case "storage_full":
      return DRIVE_FULL_TEXT;
    case "drive_not_connected":
      return "Google Drive isn't connected yet. Finish signing in with Google first.";
    case "oauth_state_invalid":
      return "That sign-in link expired or was already used. Start again.";
    case "no_refresh_token":
      return "Google didn't send a long-lived sign-in. Remove SoundBucket at Google Account → Security → Third-party access, then connect again.";
    case "oauth_denied":
      return "You didn't allow SoundBucket to use Google Drive.";
    case "too_many_streams":
      return "Too many listens at once. Stop one and try again.";
    case "drive_rate_limited":
      return "Google Drive is busy. Trying again shortly.";
    case "drive_download_quota":
      return "Google Drive's daily download limit has been reached. Try again tomorrow.";
    case "library_unavailable":
      return "This library is unavailable right now.";
    case "drive_upstream_error":
      return "Google Drive had a problem. Try again in a moment.";
  }
  return null;
}

/** Any API error to a sentence: Drive codes first, then the shared messages. */
export function driveOrApiMessage(err: unknown): string {
  return driveErrorMessage(err) ?? errorMessage(err);
}
