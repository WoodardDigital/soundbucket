import type { QuotaExceededDetails } from "@soundbucket/api";
import { compactBytes, freeBytes } from "../upload/format";
import { ApiError } from "./client";

/** Where the error came from decides some wording ("Wrong username or password" vs "Wrong password"). */
export type ErrorContext = "login" | "mfa" | "setup" | "invite" | "password" | "totp" | "generic";

function minutes(sec: number | null): number {
  return Math.max(1, Math.ceil((sec ?? 60) / 60));
}

export const READ_ONLY_TEXT =
  "This server's storage is read-only, so uploads and new libraries are turned off.";

/** "Not enough storage allowance. You have 2 GB free; these files need 3 GB." from `details`. */
export function quotaMessage(details: unknown): string {
  const d = details as Partial<QuotaExceededDetails> | undefined;
  if (
    d &&
    typeof d.maxBytes === "number" &&
    typeof d.usedBytes === "number" &&
    typeof d.requestedBytes === "number"
  ) {
    const free = freeBytes(d.usedBytes + (d.reservedBytes ?? 0), d.maxBytes);
    return `Not enough storage allowance. You have ${compactBytes(free)} free; these files need ${compactBytes(d.requestedBytes)}.`;
  }
  return "Not enough storage allowance.";
}

/** Sentences for the phase 5 error codes (5a.12), or null when the code is not one of them. */
export function uploadCodeMessage(err: ApiError): string | null {
  switch (err.code) {
    case "storage_read_only":
      return READ_ONLY_TEXT;
    case "uploads_disabled":
      return "Uploads have been turned off by an admin.";
    case "user_libraries_disabled":
      return "Creating your own libraries isn't set up on this server.";
    case "library_limit":
      return "You've reached the number of libraries you can create.";
    case "upload_limit":
      return "You have too many unfinished uploads. Finish or discard one first.";
    case "upload_forbidden":
      return "You can't upload to that library.";
    case "quota_exceeded":
      return quotaMessage(err.details);
    case "part_too_large":
    case "bad_part_size":
      return "A piece of the file had the wrong size. Choose the file again.";
    case "unsupported_type":
      return "That file type can't be uploaded here.";
    case "unsupported_library_kind":
      return "Podcast libraries can't take uploads.";
    case "too_many_parts":
      return "That file is too large to upload.";
    case "too_many_files":
      return "Too many files in one upload.";
    case "file_too_large":
      return "That file is larger than the upload limit.";
    case "upload_stalled":
      return "The upload stalled. Retry to continue.";
    case "too_many_uploads":
      return "Too many uploads at once. Trying again shortly.";
    case "part_corrupt":
    case "storage_error":
      return "The storage service had a problem. Retry to continue.";
    case "name_taken":
      return "A library with that name already exists.";
    case "invalid_name":
      return "Library name must be 1 to 100 characters.";
  }
  return null;
}

/** Per-file reject codes from the server, as sentences. */
export function rejectMessage(code: string | null | undefined): string {
  switch (code) {
    case "unsupported_type":
      return "This file type isn't supported here";
    case "not_audio":
      return "This doesn't look like an audio file";
    case "not_image":
      return "This doesn't look like an image";
    case "unplayable_codec":
      return "This audio format can't be played in a browser";
    case "probe_failed":
      return "The file couldn't be read";
    case "size_mismatch":
    case "incomplete":
      return "The file didn't arrive completely";
    case "destination_exists":
      return "A file with this name is already in that folder";
    case "duplicate_cover":
      return "There is already a cover image for this folder";
    case "ambiguous_cover":
      return "The cover can't be matched to one album";
    case "quota_exceeded":
      return "Not enough storage allowance";
    case "upload_forbidden":
      return "You no longer have permission to upload here";
    case "storage_error":
      return "The storage service had a problem";
  }
  return "This file couldn't be added";
}

/** Friendly text for an API failure. Never shows a raw error code. */
export function errorMessage(err: unknown, ctx: ErrorContext = "generic"): string {
  if (!(err instanceof ApiError)) return "Something went wrong. Try again.";
  if (err.isNetwork) return "Can't reach the server. Check your connection.";
  const upload = uploadCodeMessage(err);
  if (upload) return upload;
  switch (err.status) {
    case 429: {
      const n = minutes(err.retryAfterSec);
      return `Too many attempts. Try again in ${n} ${n === 1 ? "minute" : "minutes"}.`;
    }
    case 413:
      return "That request was too large.";
    case 500:
    case 502:
    case 503:
    case 504:
      return "The server had a problem. Try again in a moment.";
  }
  switch (err.code) {
    case "invalid_credentials":
      return ctx === "login" ? "Wrong username or password" : "Wrong password";
    case "step_up_required":
      return "Confirm with your password and authenticator code to do this.";
    case "step_up_failed":
      return "Wrong password or code";
    case "self_target_refused":
      return "You can't do this to your own account here. Use Account security instead.";
    case "invalid_challenge":
      return "That sign-in expired. Start again.";
    case "invalid_code":
      return ctx === "mfa" ? "Wrong code. Try again." : "That code isn't right. Try again.";
    case "invalid_setup_token":
      return "That setup token isn't right.";
    case "setup_complete":
      return "This server is already set up. Sign in instead.";
    case "invalid_password":
      return "Password must be 12 to 256 characters and different from the username.";
    case "invalid_username":
      return "Username must be 3 to 32 characters: letters, numbers, dot, dash or underscore.";
    case "username_taken":
      return "That username is taken.";
    case "invite_not_found":
    case "invite_expired":
    case "invite_revoked":
    case "invite_used_up":
      return "This invite is no longer valid.";
    case "totp_required":
      return "Your server requires two-factor, so it can't be turned off.";
    case "totp_already_enabled":
      return "Two-factor is already on.";
    case "totp_not_enabled":
      return "Two-factor isn't on.";
    case "no_pending_enrolment":
      return "Start again from the password step.";
    case "mfa_setup_required":
      return "Finish setting up two-factor first.";
    case "csrf_rejected":
      return "The server rejected this request. Reload the page and try again.";
    case "name_taken":
      return "A library with that name already exists.";
    case "prefix_overlap":
      return "That folder overlaps another library.";
    case "invalid_prefix":
      return "That folder isn't valid. Use a path inside the bucket, without a leading slash.";
    case "invalid_name":
      return "Library name must be 1 to 100 characters.";
    case "download_forbidden":
      return "Downloads aren't allowed for this library.";
    case "too_many_downloads":
      return "Too many downloads at once. Try again shortly.";
    case "unauthorized":
      return "You've been signed out. Sign in again.";
    case "not_found":
      return "Not found.";
    case "invalid_request":
      return err.message || "Check the form and try again.";
  }
  return "Something went wrong. Try again.";
}
