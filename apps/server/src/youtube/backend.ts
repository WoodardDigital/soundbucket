/**
 * The YouTube backend abstraction (YOUTUBE-ADSKIP-SPEC 9.5). One interface, chosen by the admin
 * setting; `ytdlp_local` is implemented, `ytdlp_remote` and `invidious` plug in later (see `registry`
 * in `index.ts`). A backend never touches the database: the service owns state, retries and the
 * circuit breaker, and classifies failures through `YoutubeBackendError`.
 */
import type { YoutubeBackendId } from "../db/schema.js";
import { redactUrlText } from "../podcasts/ssrf.js";
import type { ParsedYoutubeInput, YoutubeKind } from "./input.js";

export type YoutubeErrorCode =
  | "bot_check"
  | "rate_limited"
  | "extractor_broken"
  | "video_unavailable"
  | "live_not_ended"
  | "too_long"
  | "too_large"
  | "no_audio"
  | "network"
  | "timeout"
  | "list_failed"
  | "not_available_yet"
  | "misconfigured"
  | "worker_offline";

/** Stable codes that never burn a normal attempt: the IP or the backend is the problem, not the video. */
export const BACKEND_WIDE_CODES: ReadonlySet<YoutubeErrorCode> = new Set([
  "bot_check",
  "rate_limited",
]);

/** A failure of a backend call. `detail` is redacted and capped at 200 characters. */
export class YoutubeBackendError extends Error {
  readonly detail: string;
  constructor(
    readonly code: YoutubeErrorCode,
    detail = "",
    /** Seconds the upstream asked us to wait, when known. */
    readonly retryAfterSec?: number,
  ) {
    super(code);
    this.name = "YoutubeBackendError";
    this.detail = redactUrlText(detail).slice(0, 200);
  }
}

export type LiveStatus = "none" | "upcoming" | "live" | "was_live";

export interface VideoMeta {
  id: string;
  title: string;
  /** Null when the listing did not carry it. */
  durationMs: number | null;
  /**
   * Epoch ms of the upload date, null when unknown. Flat listings give at best an approximate date
   * (yt-dlp `approximate_date`, Invidious `published`); the exact one arrives with the download.
   */
  uploadedAt: number | null;
  liveStatus: LiveStatus;
}

export interface ResolvedSource {
  kind: YoutubeKind;
  /** `UC...` or `PL...`. */
  id: string;
  title: string;
  /** `@name` when known. */
  handle: string | null;
  /** The channel avatar or the playlist's thumbnail, when the backend gave one. Fetched by the server, never by clients. */
  coverUrl?: string | null;
}

export interface AcquireJob {
  /** The episode being fetched (the remote backend keys its job on it). */
  episodeId?: string;
  videoId: string;
  /** False keeps the video stream too. */
  audioOnly: boolean;
  /** Videos longer than this are refused (`too_long`). */
  maxMinutes: number | null;
  /** Byte cap of the output (`too_large`). */
  maxBytes: number;
}

/** A local file produced in the job directory. */
export interface AcquiredFile {
  kind: "file";
  path: string;
  /** Lower-case extension without a dot, as written by the backend. */
  ext: string;
  /** Exact upload time (epoch ms) from the video's own metadata, when the backend had it. */
  uploadedAt?: number | null;
}

/** The remote backend hands the work to a worker; the episode is looked at again at `retryAt`. */
export interface AcquirePending {
  kind: "pending";
  retryAt: number;
}

export type AcquireResult = AcquiredFile | AcquirePending;

export interface BackendStatus {
  id: YoutubeBackendId;
  /** Can this backend run on this server now. */
  available: boolean;
  /** Plain-language reason when not available. */
  reason: string | null;
  version: string | null;
}

export interface YoutubeBackend {
  readonly id: YoutubeBackendId;
  resolveSource(input: ParsedYoutubeInput): Promise<ResolvedSource>;
  listVideos(src: { kind: YoutubeKind; id: string }, opts: { limit: number }): Promise<VideoMeta[]>;
  /** A local audio file in `dir` (local, invidious) or `pending` (remote). */
  acquireAudio(job: AcquireJob, dir: string): Promise<AcquireResult>;
  status(): Promise<BackendStatus>;
}

/** A backend that is named but cannot run (a test seam; every shipped backend is real). */
export function unavailableBackend(id: YoutubeBackendId): YoutubeBackend {
  const err = () =>
    new YoutubeBackendError("not_available_yet", `the ${id} backend is not available yet`);
  return {
    id,
    resolveSource: () => Promise.reject(err()),
    listVideos: () => Promise.reject(err()),
    acquireAudio: () => Promise.reject(err()),
    status: async () => ({
      id,
      available: false,
      reason: "This backend is not available yet.",
      version: null,
    }),
  };
}

/** Classify yt-dlp output (stderr) into a stable code. Raw text never leaves this function but redacted. */
export function classifyYtdlpFailure(
  stderr: string,
  opts: { timedOut?: boolean; exitCode?: number | null } = {},
): YoutubeBackendError {
  const s = stderr.slice(-4096);
  const detail = s.trim().split("\n").slice(-2).join(" ");
  if (opts.timedOut) return new YoutubeBackendError("timeout", "yt-dlp timed out");
  if (/confirm your age|age.restricted/i.test(s)) {
    return new YoutubeBackendError("video_unavailable", detail);
  }
  if (
    /sign in to confirm (you.re|you are) not a bot|confirm you.re not a bot|use --cookies/i.test(s)
  ) {
    return new YoutubeBackendError("bot_check", detail);
  }
  if (/HTTP Error 429|too many requests|rate.?limit/i.test(s)) {
    const m = /retry[- ]after[: ]+(\d{1,6})/i.exec(s);
    return new YoutubeBackendError("rate_limited", detail, m ? Number(m[1]) : undefined);
  }
  if (/premieres? in|live event will begin|this live event|is live\b|upcoming/i.test(s)) {
    return new YoutubeBackendError("live_not_ended", detail);
  }
  if (
    /video unavailable|private video|this video is private|has been removed|members-only|join this channel|age.restricted|confirm your age|not available in your country|blocked it in your country|account.*terminated|copyright|no longer available/i.test(
      s,
    )
  ) {
    return new YoutubeBackendError("video_unavailable", detail);
  }
  if (/file is larger than max-filesize|larger than --max-filesize/i.test(s)) {
    return new YoutubeBackendError("too_large", detail);
  }
  if (/requested format is not available|no video formats|no audio/i.test(s)) {
    return new YoutubeBackendError("no_audio", detail);
  }
  if (
    /unable to extract|unable to download webpage.*(parse|json)|nsig|player response|signature|unsupported url|ExtractorError|Traceback|http error 403|forbidden/i.test(
      s,
    )
  ) {
    return new YoutubeBackendError("extractor_broken", detail);
  }
  if (
    /timed? ?out|connection (reset|refused)|temporary failure|name resolution|network is unreachable|unable to download|urlopen error/i.test(
      s,
    )
  ) {
    return new YoutubeBackendError("network", detail);
  }
  return new YoutubeBackendError("extractor_broken", detail || `exit ${opts.exitCode ?? "?"}`);
}
