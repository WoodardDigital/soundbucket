/**
 * YouTube sources (YOUTUBE-ADSKIP-SPEC section 9). Every call to the YouTube routes lives here. The
 * request and response shapes are the server's own zod schemas from `@soundbucket/api`.
 */
import {
  type PodcastCreate,
  type PodcastDetail,
  PodcastDetail as PodcastDetailSchema,
  YOUTUBE_TOS_TEXT,
  type YoutubeAdminStatus,
  YoutubeAdminStatus as YoutubeAdminStatusSchema,
  type YoutubeBackendId,
  type YoutubeConfigResponse,
  YoutubeConfigResponse as YoutubeConfigSchema,
  type YoutubeResolveResponse,
  YoutubeResolveResponse as YoutubeResolveSchema,
  type YoutubeSettingsPut,
  type YoutubeSourceInfo,
  type YoutubeSourceKind,
  type YoutubeSourceOptions,
  type YoutubeSourceOptionsPatch,
  type YoutubeWorkerCreated,
  YoutubeWorkerCreated as YoutubeWorkerCreatedSchema,
  type YoutubeWorkerInfo,
  YoutubeWorkerInfo as YoutubeWorkerInfoSchema,
} from "@soundbucket/api";
import { SvelteMap } from "svelte/reactivity";
import { request } from "../api/client";

const enc = encodeURIComponent;

export type {
  YoutubeAdminStatus,
  YoutubeSettingsPut,
  YoutubeSourceInfo,
  YoutubeSourceKind,
  YoutubeSourceOptions,
  YoutubeWorkerCreated,
  YoutubeWorkerInfo,
};
export { YOUTUBE_TOS_TEXT };
export type YoutubeBackend = YoutubeBackendId;
export type YoutubeConfig = YoutubeConfigResponse;
export type YoutubeResolved = YoutubeResolveResponse;
/** Per-source options as the server sends them back. */
export type YoutubeOptions = YoutubeSourceInfo["options"];
export type YoutubeSource = YoutubeSourceInfo;

/** The server's cap on `backfill` (`SB_YT_BACKFILL_MAX`); the schema itself allows up to 500. */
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
export function youtubeOf(show: unknown): YoutubeSourceInfo | null {
  const y = (show as { youtube?: YoutubeSourceInfo | null } | null)?.youtube;
  return y?.kind && y.id ? y : null;
}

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
  config: () => request<YoutubeConfig>("/api/youtube/config", { schema: YoutubeConfigSchema }),
  /** `library` is optional on the server; pass the one the add flow has selected. */
  resolve: (input: string, library?: string) =>
    request<YoutubeResolved>("/api/youtube/resolve", {
      method: "POST",
      body: { input },
      query: { library },
      schema: YoutubeResolveSchema,
    }),
  /** `POST /api/podcasts` with a YouTube source: 201 with the full show detail. */
  createPodcast: (body: PodcastCreate) =>
    request<PodcastDetail>("/api/podcasts", {
      method: "POST",
      body,
      schema: PodcastDetailSchema,
    }),
  patchOptions: (podcastId: string, options: YoutubeSourceOptionsPatch) =>
    request<YoutubeSourceInfo | null>(`/api/podcasts/${enc(podcastId)}/youtube`, {
      method: "PATCH",
      body: options,
    }),
  adminStatus: () =>
    request<YoutubeAdminStatus>("/api/admin/youtube/status", {
      schema: YoutubeAdminStatusSchema,
    }),
  /** Answers with the new status. */
  adminSettings: (body: YoutubeSettingsPut) =>
    request<YoutubeAdminStatus>("/api/admin/youtube/settings", {
      method: "PUT",
      body,
      schema: YoutubeAdminStatusSchema,
    }),
  adminUnblock: () => request<unknown>("/api/admin/youtube/unblock", { method: "POST", body: {} }),
  adminUpdateYtdlp: () =>
    request<{ outcome: string }>("/api/admin/youtube/ytdlp/update", { method: "POST", body: {} }),
  adminRollbackYtdlp: () =>
    request<{ outcome: string }>("/api/admin/youtube/ytdlp/rollback", {
      method: "POST",
      body: {},
    }),
  /** A Netscape `cookies.txt`. The server never sends it back. */
  adminSetCookies: (cookies: string) =>
    request<unknown>("/api/admin/youtube/cookies", { method: "PUT", body: { cookies } }),
  adminCreateWorker: (label: string) =>
    request<YoutubeWorkerCreated>("/api/admin/youtube/workers", {
      method: "POST",
      body: { label },
      schema: YoutubeWorkerCreatedSchema,
    }),
  adminRenameWorker: (id: string, label: string) =>
    request<YoutubeWorkerInfo>(`/api/admin/youtube/workers/${enc(id)}`, {
      method: "PATCH",
      body: { label },
      schema: YoutubeWorkerInfoSchema,
    }),
  adminRotateWorker: (id: string) =>
    request<YoutubeWorkerCreated>(`/api/admin/youtube/workers/${enc(id)}/rotate`, {
      method: "POST",
      body: {},
      schema: YoutubeWorkerCreatedSchema,
    }),
  adminRevokeWorker: (id: string) =>
    request<unknown>(`/api/admin/youtube/workers/${enc(id)}`, { method: "DELETE" }),
  adminClearCookies: () => request<unknown>("/api/admin/youtube/cookies", { method: "DELETE" }),
};

const ERRORS: Record<string, string> = {
  youtube_disabled: "YouTube isn't turned on for this server.",
  youtube_channel_limit: "This server has reached its limit of YouTube sources.",
  youtube_video_not_supported: "That's a single video. Paste a channel or a playlist link instead.",
  youtube_mix_not_supported: "Mix and radio lists can't be followed. Use a regular playlist.",
  youtube_list_not_supported:
    "That kind of list can't be followed. Use a channel or a regular playlist.",
  youtube_private_list: "Private lists such as Liked and Watch Later can't be followed.",
  youtube_not_found: "Couldn't find that channel or playlist.",
  youtube_unsupported_host: "That isn't a YouTube link.",
  youtube_host_not_supported: "That isn't a YouTube link.",
  youtube_input_invalid: "That isn't a YouTube channel or playlist link.",
  invalid_youtube_input: "That isn't a YouTube channel or playlist link.",
  youtube_blocked: "YouTube is blocking this server right now. Try again later.",
  youtube_backend_unavailable: "That backend isn't available on this server yet.",
  youtube_worker_offline:
    "No fetch worker is online. Start your worker, or pick another backend, then try again.",
  invidious_url_required: "Enter your Invidious address before choosing Invidious.",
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

export type YoutubeNotReadyState = "downloading" | "not_downloaded" | "failed";

/** Short labels for a YouTube episode with no copy to play yet. */
export const NOT_READY_LABEL: Record<YoutubeNotReadyState, string> = {
  downloading: "Downloading…",
  not_downloaded: "Not downloaded yet",
  failed: "Download failed",
};

/** The `youtube_not_ready` state of an error (409 from stream, fetch and audio), or null. */
export function notReadyState(err: unknown): YoutubeNotReadyState | null {
  const e = err as { code?: string; state?: string } | null;
  if (e?.code !== "youtube_not_ready") return null;
  return e.state === "downloading" || e.state === "failed" ? e.state : "not_downloaded";
}

/** Player text for a `youtube_not_ready` error, or null for any other error. */
export function notReadyMessage(err: unknown): string | null {
  const st = notReadyState(err);
  if (!st) return null;
  if (st === "downloading") return "Downloading… try again in a moment.";
  if (st === "failed") return "Download failed. It will be retried, or ask an admin to check.";
  return "Not downloaded yet. Keep (pin) the episode to download it.";
}

/** The list-row state for an episode's copy state, or null when there is nothing to say. */
export function notReadyFromPreserve(p: string | undefined): YoutubeNotReadyState | null {
  if (p === "queued" || p === "running") return "downloading";
  if (p === "failed") return "failed";
  if (p === "none") return "not_downloaded";
  return null;
}

/** Episodes that just failed to play for want of a copy, so the list can show why. */
const notReady = new SvelteMap<string, YoutubeNotReadyState>();
export const youtubeNotReady = {
  set: (id: string, s: YoutubeNotReadyState) => void notReady.set(id, s),
  get: (id: string): YoutubeNotReadyState | undefined => notReady.get(id),
};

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
  list_failed: "Couldn't read the list of videos.",
};
export const failureText = (code: string | null | undefined): string =>
  code ? (FAILURES[code] ?? `Error: ${code}`) : "";

/** One-line backend state for the admin card. */
export function backendStateText(s: YoutubeAdminStatus["backendState"], now = Date.now()): string {
  if (s.status === "degraded") return `Having trouble. ${failureText(s.reason)}`.trim();
  if (s.status !== "blocked") return "Working";
  const until =
    s.blockedUntil && s.blockedUntil > now
      ? ` Retrying in ${Math.max(1, Math.ceil((s.blockedUntil - now) / 60_000))} min.`
      : "";
  return `Blocked. ${failureText(s.reason) || "YouTube is refusing the server."}${until}`;
}

/** Toast text for the outcome of a yt-dlp update or rollback. */
export function ytdlpOutcomeText(outcome: string | undefined, kind: "update" | "rollback"): string {
  if (outcome === "ok") return "yt-dlp updated.";
  if (outcome === "unchanged") return "yt-dlp is already up to date.";
  if (outcome === "rolled_back") return "Rolled back to the previous yt-dlp.";
  if (outcome === "failed")
    return kind === "update"
      ? "Couldn't update yt-dlp. It may be set by the server's configuration."
      : "There is no previous yt-dlp version.";
  return kind === "update" ? "Update finished." : "Rolled back.";
}
