/** Words for snippet sharing: kinds, failures and errors, as plain sentences. */
import type { ShareFailure, ShareKind, ShareLimits, ShareOut } from "@soundbucket/api";
import { ApiError } from "../api/client";
import { capFor, capSentence } from "./range";

export const KIND_LABEL: Record<ShareKind, string> = {
  track: "Song",
  episode: "Podcast episode",
  book: "Audiobook",
  sermon: "Sermon",
  playlist: "Playlist",
};

/** The label for a kind, tolerating one a newer server sends that this app does not know. */
export const kindLabel = (kind: string): string => KIND_LABEL[kind as ShareKind] ?? "Link";

export const FAILURE_TEXT: Record<ShareFailure, string> = {
  source_unavailable: "The audio isn't available right now. Try again later.",
  unsupported_audio: "This audio format can't be cut into a clip.",
  too_large: "That part is too large to cut. Try a shorter clip.",
  build_failed: "The clip couldn't be made. Try a different part.",
};

export function failureText(code: ShareFailure | null): string {
  return code ? FAILURE_TEXT[code] : "The clip couldn't be made. Try again.";
}

/** The sentence shown when creating a link, or reading the list, fails. */
export function shareErrorText(
  err: unknown,
  ctx: { kind: ShareKind; limits: ShareLimits | null },
): string {
  if (!(err instanceof ApiError)) return "Couldn't make the link. Try again.";
  if (err.isNetwork) return "Sharing needs a connection. Check yours and try again.";
  switch (err.code) {
    case "invalid_range": {
      const cap = err.maxMs ?? (ctx.limits ? capFor(ctx.kind, ctx.limits) : null);
      const min = err.minMs ?? ctx.limits?.minMs ?? 5000;
      // A range that is too short has a different fix from one that is too long.
      return cap
        ? `${capSentence(ctx.kind, cap)} They must also be at least ${Math.round(min / 1000)} seconds.`
        : "That range isn't allowed. Move the handles and try again.";
    }
    case "range_too_short":
      return "Too close to the end of this part of the recording. Move the start earlier.";
    case "sharing_disabled":
      return "Sharing is turned off on this server.";
    case "playlist_too_long": {
      const max = err.maxTracks ?? ctx.limits?.maxPlaylistTracks;
      return max
        ? `This playlist has more than ${max} songs, which is the most that can be shared.`
        : "This playlist has too many songs to share.";
    }
    case "empty_playlist":
      return "This playlist has no songs to share. Add some and try again.";
    case "playlist_sharing_disabled":
      return "Sharing playlists is turned off on this server.";
    case "not_found":
      return "This can't be shared. It may have been removed or moved.";
    case "too_many_shares":
      return "You have too many active links. Remove some under Library, My shares, then try again.";
    case "rate_limited": {
      const min = Math.max(1, Math.ceil((err.retryAfterSec ?? 60) / 60));
      return `You've made a lot of links in a short time. Try again in ${min} ${min === 1 ? "minute" : "minutes"}.`;
    }
    case "share_busy":
      return "The server is busy cutting other clips. Try again in a few seconds.";
    default:
      return "Couldn't make the link. Try again.";
  }
}

/**
 * The link as an absolute URL. The server sends a relative path when it has no public address and
 * the request's Host header was unusual: resolve that against where this app is open.
 */
export function absoluteShareUrl(url: string, origin: string = location.origin): string {
  if (/^https?:\/\//i.test(url)) return url;
  return `${origin.replace(/\/+$/, "")}${url.startsWith("/") ? "" : "/"}${url}`;
}

/** "Expires in 29 days", "Expires tomorrow", "Expires today", "Expired". */
export function expiresText(expiresAt: number, now = Date.now()): string {
  const ms = expiresAt - now;
  if (ms <= 0) return "Expired";
  const days = Math.floor(ms / 86_400_000);
  if (days >= 2) return `Expires in ${days} days`;
  if (ms >= 86_400_000) return "Expires tomorrow";
  return "Expires today";
}

/** The part of the item a link plays: "1:30 to 2:00". */
export function rangeText(
  s: Pick<ShareOut, "startMs" | "endMs">,
  clock: (ms: number) => string,
): string {
  return `${clock(s.startMs)} to ${clock(s.endMs)}`;
}
