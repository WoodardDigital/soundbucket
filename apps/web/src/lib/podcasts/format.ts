/** Pure formatters and maps for the podcast screens (4b.1 to 4b.4). */
import type { EpisodeSummary } from "@soundbucket/api";
import { formatAlbumLength, formatBytes } from "../format";
import type { EpisodeDownloadRecord } from "../offline/idb";

/** Unplayed badge text: hidden at 0 (null), `99+` above 99. */
export function badgeText(n: number): string | null {
  if (n <= 0) return null;
  return n > 99 ? "99+" : String(n);
}
export function badgeLabel(n: number): string {
  return `${n} unplayed ${n === 1 ? "episode" : "episodes"}`;
}

const DAY = 86_400_000;

/** "Today", "Yesterday", "3 days ago", "Last week", "2 weeks ago", else a short date. */
export function relativeDay(ts: number, now = Date.now()): string {
  const startOf = (t: number) => {
    const d = new Date(t);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  const days = Math.round((startOf(now) - startOf(ts)) / DAY);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  if (days < 14) return "Last week";
  if (days < 31) return `${Math.floor(days / 7)} weeks ago`;
  return new Date(ts).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function episodeProgressPct(e: Pick<EpisodeSummary, "progress">): number {
  const p = e.progress;
  if (!p || p.durationMs <= 0) return 0;
  if (p.isFinished) return 100;
  return Math.min(100, Math.round((p.positionMs / p.durationMs) * 100));
}

export function isPlayed(e: Pick<EpisodeSummary, "progress">): boolean {
  return e.progress?.isFinished === true;
}
export function isInProgress(e: Pick<EpisodeSummary, "progress">): boolean {
  return !!e.progress && !e.progress.isFinished && e.progress.positionMs > 0;
}

/**
 * Meta line of a row: "Today · 46 min", "28 min left · 30%" (in progress), "Last week · 52 min · Played".
 * `withShow` prefixes the show name (Latest episodes, Home).
 */
export function episodeMeta(
  e: EpisodeSummary,
  opts: { withShow?: boolean; now?: number } = {},
): string {
  const parts: string[] = [];
  if (opts.withShow) parts.push(e.podcastTitle);
  const dur = e.durationMs ?? e.progress?.durationMs ?? null;
  if (isInProgress(e) && e.progress && e.progress.durationMs > 0) {
    parts.push(`${formatAlbumLength(e.progress.durationMs - e.progress.positionMs)} left`);
    parts.push(`${episodeProgressPct(e)}%`);
    return parts.join(" · ");
  }
  parts.push(relativeDay(e.pubDate, opts.now));
  if (dur) parts.push(formatAlbumLength(dur));
  if (isPlayed(e)) parts.push("Played");
  return parts.join(" · ");
}

/** Mark of a typographic tile: the show name. */
export const showMark = (title: string) => title;

/** The error text of a failed Add podcast call, by server code (4b.2). */
export const ADD_ERRORS: Record<string, string> = {
  feed_url_invalid: "That doesn't look like a feed address.",
  feed_url_blocked: "That address isn't allowed. SoundBucket only fetches public feeds.",
  feed_unreachable: "Couldn't reach that feed. Check the address and try again.",
  feed_too_large: "That feed is too large.",
  not_a_feed: "That address isn't a podcast feed.",
  no_playable_episodes:
    "That feed has no audio or video episodes (YouTube and Spotify-only shows aren't supported).",
  bucket_read_only:
    "This server's bucket is read-only, so episodes can't be kept on it. Streaming works.",
  no_storage_allowance:
    "You have no storage allowance, so episodes can't be saved. Streaming works.",
  quota_exceeded: "Your storage is full, so episodes can't be saved. Streaming works.",
  rate_limited: "Too many tries. Wait a moment.",
  drive_read_only: "Saving to Google Drive is turned off on this server. Streaming works.",
  storage_full: "Your Google Drive is full. Free some space in Drive, then try again.",
  drive_owner_only:
    "Only the person who owns this Google Drive library can change what's saved in it. You can still follow and play.",
  already_subscribed: "Already added",
  podcasts_disabled: "Podcasts are turned off on this server.",
  wrong_library_kind: "That library isn't a podcast library.",
  invalid_request: "Check the values and try again.",
};
export const READ_ONLY_TEXT = ADD_ERRORS.bucket_read_only as string;

/** The caller's storage facts from `GET /api/podcasts` capabilities. */
export interface StorageCaps {
  preserve: boolean;
  preserveReason?: "read_only" | "no_allowance" | "full" | null;
  storage?: { usedBytes: number; maxBytes: number } | null;
}

/** Where a podcast library keeps saved episodes. */
export type PodcastStorageWhere = "server" | "drive";

/**
 * Storage choice for one podcast library. A Drive library saves into the owner's Google Drive, so the
 * server's allowance and bucket facts do not apply: it is offered unless Drive can't be written to.
 */
export function podcastStorageFor(
  lib: { storageType?: "s3" | "gdrive"; uploads?: { available: boolean } } | null | undefined,
  caps: StorageCaps,
): { where: PodcastStorageWhere; allowed: boolean; blocked: string | null } {
  if (lib?.storageType === "gdrive") {
    const ok = lib.uploads?.available !== false;
    return {
      where: "drive",
      allowed: ok,
      blocked: ok
        ? null
        : "Google Drive can't be written to right now. Reconnect to save episodes.",
    };
  }
  return { where: "server", allowed: caps.preserve, blocked: preserveBlockedText(caps) };
}

/** Short reason "Save episodes to storage" is unavailable; null when it is available. */
export function preserveBlockedText(c: StorageCaps): string | null {
  if (c.preserve) return null;
  switch (c.preserveReason) {
    case "read_only":
      return "Storage is read-only";
    case "no_allowance":
      return "No storage allowance";
    case "full":
      return c.storage
        ? `Storage full: ${formatBytes(c.storage.usedBytes)} of ${formatBytes(c.storage.maxBytes)} used`
        : "Storage full";
    default:
      return READ_ONLY_TEXT;
  }
}

export function addErrorMessage(err: {
  isNetwork?: boolean;
  code?: string;
  message?: string;
}): string {
  if (err.isNetwork) return "You're offline";
  return ADD_ERRORS[err.code ?? ""] ?? "Couldn't add that podcast. Try again.";
}

/** Retention choices of the Add and mode sheets. */
export type RetentionChoice = "all" | "last_n" | "days";
export const RETENTION_LIMITS: Record<
  Exclude<RetentionChoice, "all">,
  { min: number; max: number }
> = {
  last_n: { min: 1, max: 1000 },
  days: { min: 1, max: 3650 },
};
export function retentionValid(kind: RetentionChoice, value: number): boolean {
  if (kind === "all") return true;
  const l = RETENTION_LIMITS[kind];
  return Number.isInteger(value) && value >= l.min && value <= l.max;
}
export function retentionLabel(kind: RetentionChoice, value: number | null): string {
  if (kind === "last_n") return `Last ${value ?? "N"} episodes`;
  if (kind === "days") return `Last ${value ?? "N"} days`;
  return "Keep all";
}

/** Short manager-facing reason for a failing feed ("feed_unreachable" and the like). */
export function feedErrorReason(lastError: string | null): string {
  if (!lastError) return "unknown error";
  const code = lastError.split(/[\s:]/)[0] ?? "";
  const known: Record<string, string> = {
    feed_unreachable: "the feed couldn't be reached",
    feed_url_blocked: "the address is no longer allowed",
    not_a_feed: "it stopped being a podcast feed",
    feed_too_large: "the feed is too large",
    timeout: "the request timed out",
    bad_status: "the server returned an error",
  };
  return known[code] ?? lastError.slice(0, 80);
}

/** A downloaded snapshot older than a day is re-fetched when online. */
export const SNAPSHOT_MAX_AGE_MS = DAY;
export function snapshotIsStale(
  rec: Pick<EpisodeDownloadRecord, "addedAt" | "refreshedAt">,
  now = Date.now(),
): boolean {
  return now - (rec.refreshedAt ?? rec.addedAt) > SNAPSHOT_MAX_AGE_MS;
}

/** Group downloaded episodes by show for the offline Podcasts tab. */
export function showsFromDownloads(recs: EpisodeDownloadRecord[]) {
  const map = new Map<
    string,
    { id: string; title: string; coverHash: string | null; count: number }
  >();
  for (const r of recs) {
    if (r.status !== "complete") continue;
    const id = r.snapshot.episode.podcastId;
    const cur = map.get(id);
    if (cur) cur.count++;
    else
      map.set(id, { id, title: r.snapshot.showTitle, coverHash: r.snapshot.coverHash, count: 1 });
  }
  return [...map.values()].sort((a, b) => a.title.localeCompare(b.title));
}
