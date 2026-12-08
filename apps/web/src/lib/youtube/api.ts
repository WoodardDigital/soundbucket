/**
 * YouTube sources (YOUTUBE-ADSKIP-SPEC section 9). Every call to the YouTube routes lives here so the
 * paths are easy to adjust when the server's `packages/api` schemas land. The types below mirror
 * spec 9.1, 9.2, 9.8, 9.9 and 9.10; swap them for the shared zod types when those exist.
 */
import { request } from "../api/client";

const enc = encodeURIComponent;

export type YoutubeBackend = "ytdlp_local" | "ytdlp_remote" | "invidious";
export type YoutubeSourceKind = "channel" | "playlist";

/** `GET /api/youtube/config`: all a member needs to show or hide the option. */
export interface YoutubeConfig {
  enabled: boolean;
}

/** `POST /api/youtube/resolve`: what the input points at. Never starts a download. */
export interface YoutubeResolved {
  kind: YoutubeSourceKind;
  id: string;
  displayName: string;
  /** Cover image URL served by the server, or null. */
  cover: string | null;
}

/** Per-source options (spec 9.9). */
export interface YoutubeOptions {
  /** Audio only (default). Off keeps the video too. */
  audioOnly: boolean;
  /** Longest episode to fetch, in minutes; null for no limit. */
  maxMinutes: number | null;
  /** Skip Shorts (default on). */
  skipShorts: boolean;
  /** How many past videos to fetch when the source is added. */
  backfill: number;
}

/** What a YouTube-sourced show carries (assumed to ride on the podcast detail as `youtube`). */
export interface YoutubeSource {
  kind: YoutubeSourceKind;
  id: string;
  options: YoutubeOptions;
}

export const YT_BACKFILL_MAX = 50;
export const YT_MAX_MINUTES = 1440;

export const defaultYoutubeOptions = (): YoutubeOptions => ({
  audioOnly: true,
  maxMinutes: null,
  skipShorts: true,
  backfill: 10,
});

/** `options` are valid when the numbers are inside the server's limits. */
export function youtubeOptionsValid(o: YoutubeOptions): boolean {
  if (!Number.isInteger(o.backfill) || o.backfill < 0 || o.backfill > YT_BACKFILL_MAX) return false;
  if (o.maxMinutes !== null && (!Number.isInteger(o.maxMinutes) || o.maxMinutes < 1)) return false;
  if (o.maxMinutes !== null && o.maxMinutes > YT_MAX_MINUTES) return false;
  return true;
}

/** The YouTube source of a show, if it is one. */
export function youtubeOf(show: unknown): YoutubeSource | null {
  const y = (show as { youtube?: YoutubeSource | null } | null)?.youtube;
  return y?.kind && y.id ? y : null;
}

/** `GET /api/admin/youtube/status` (spec 9.8). */
export interface YoutubeAdminStatus {
  enabled: boolean;
  backend: YoutubeBackend;
  /** The saved Invidious URL, when the server includes it. */
  invidiousUrl?: string | null;
  /** When the acknowledgement was recorded, when the server includes it. */
  tosAck?: { userId: string; at: number } | null;
  /** `SB_YOUTUBE_DISABLE`: YouTube is off whatever the setting says. */
  forceDisabled?: boolean;
  backendState: {
    status: "ok" | "blocked";
    reason?: string | null;
    blockedUntil?: number | null;
    consecutive?: number;
  };
  ytdlp?: { version: string | null; lastUpdateAt: number; lastUpdateOk: boolean } | null;
  workers?: {
    id: string;
    label: string;
    online: boolean;
    lastSeenAgoSec: number;
    version: string;
  }[];
  queue: { queued: number; leased: number; failed: number };
  recentErrors: { code: string; count: number; lastAt: number }[];
  sources: {
    itemId: string;
    kind: YoutubeSourceKind;
    /** Show name, when the server includes it. */
    title?: string | null;
    listError: string | null;
    videos: number;
  }[];
}

/** `PUT /api/admin/youtube/settings`. Enabling needs `tosAck: true`. */
export interface YoutubeSettingsPut {
  enabled?: boolean;
  tosAck?: boolean;
  backend?: YoutubeBackend;
  invidiousUrl?: string | null;
}

/** The text an admin must accept to enable YouTube (spec 9.1). */
export const YOUTUBE_TOS_TEXT =
  "Downloading from YouTube is against YouTube's terms of service. This feature is meant for private installs. You are responsible for how you use it.";

export const BACKENDS: { id: YoutubeBackend; label: string; help: string }[] = [
  {
    id: "ytdlp_local",
    label: "yt-dlp on this server",
    help: "Runs yt-dlp next to the server. Simplest, but YouTube may block the server's address.",
  },
  {
    id: "ytdlp_remote",
    label: "yt-dlp on a remote worker",
    help: "A worker on another machine (for example a home connection) fetches the audio and uploads it.",
  },
  {
    id: "invidious",
    label: "Invidious",
    help: "Uses an Invidious instance you choose. Needs its address.",
  },
];

export const youtubeApi = {
  config: () => request<YoutubeConfig>("/api/youtube/config"),
  resolve: (input: string) =>
    request<YoutubeResolved>("/api/youtube/resolve", { method: "POST", body: { input } }),
  /** `POST /api/podcasts` with a YouTube source (the server adds `source` to the create body). */
  createPodcast: (body: {
    libraryId: string;
    source: { type: "youtube"; kind: YoutubeSourceKind; id: string; options: YoutubeOptions };
    storageMode?: "stream" | "preserve";
    retention?: { kind: "all" | "last_n" | "days"; value: number | null };
  }) => request<{ id: string }>("/api/podcasts", { method: "POST", body }),
  patchOptions: (podcastId: string, options: Partial<YoutubeOptions>) =>
    request<unknown>(`/api/podcasts/${enc(podcastId)}/youtube`, { method: "PATCH", body: options }),
  adminStatus: () => request<YoutubeAdminStatus>("/api/admin/youtube/status"),
  adminSettings: (body: YoutubeSettingsPut) =>
    request<unknown>("/api/admin/youtube/settings", { method: "PUT", body }),
  adminUnblock: () => request<unknown>("/api/admin/youtube/unblock", { method: "POST", body: {} }),
};

const ERRORS: Record<string, string> = {
  youtube_disabled: "YouTube isn't turned on for this server.",
  youtube_channel_limit: "This server has reached its limit of YouTube sources.",
  youtube_video_not_supported: "That's a single video. Paste a channel or a playlist link instead.",
  youtube_mix_not_supported: "Mix and radio lists can't be followed. Use a regular playlist.",
  youtube_private_list: "Private lists such as Liked and Watch Later can't be followed.",
  youtube_not_found: "Couldn't find that channel or playlist.",
  youtube_unsupported_host: "That isn't a YouTube link.",
  invalid_youtube_input: "That isn't a YouTube channel or playlist link.",
  already_subscribed: "Already added",
  rate_limited: "Too many tries. Wait a moment.",
  bucket_read_only: "Storage is read-only, so YouTube audio can't be saved.",
};

export function youtubeErrorMessage(
  err: { isNetwork?: boolean; code?: string },
  fallback = "Couldn't add that source. Try again.",
): string {
  if (err.isNetwork) return "You're offline";
  return ERRORS[err.code ?? ""] ?? fallback;
}

/** Plain-language text for a backend or source failure code (spec 9.7 and 9.8). */
const FAILURES: Record<string, string> = {
  bot_check: "YouTube is asking the server to prove it isn't a bot.",
  rate_limited: "YouTube is rate limiting the server.",
  extractor_broken: "yt-dlp no longer understands YouTube. Update yt-dlp.",
  unavailable: "The video or source is unavailable.",
  network: "Couldn't reach YouTube.",
  lease_expired: "A worker took a job and went quiet.",
  too_long: "Longer than the maximum episode length.",
  failed: "The fetch failed.",
};
export const failureText = (code: string | null | undefined): string =>
  code ? (FAILURES[code] ?? `Error: ${code}`) : "";

/** One-line backend state for the admin card. */
export function backendStateText(s: YoutubeAdminStatus["backendState"], now = Date.now()): string {
  if (s.status !== "blocked") return "Working";
  const until =
    s.blockedUntil && s.blockedUntil > now
      ? ` Retrying in ${Math.max(1, Math.ceil((s.blockedUntil - now) / 60_000))} min.`
      : "";
  return `Blocked. ${failureText(s.reason) || "YouTube is refusing the server."}${until}`;
}
