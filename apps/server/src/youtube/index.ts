/**
 * YouTube sources (YOUTUBE-ADSKIP-SPEC Stage 2, section 9): the admin settings, channels and
 * playlists as shows, listing into episodes, the acquire strategy for the preserve worker, failure
 * handling (circuit breaker, spacing, cookies) and the admin status. Everything outbound goes
 * through a `YoutubeBackend`; the yt-dlp process itself is injectable (`runner`).
 *
 * Off unless an admin enabled it (with the terms acknowledgement): with it off nothing here makes a
 * request, lists a source or downloads a video.
 */
import { randomUUID } from "node:crypto";
import { chmod, copyFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { YoutubeAdminStatus, YoutubeSourceInfo, YoutubeSourceInput } from "@soundbucket/api";
import { and, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { integrationAad, type Secrets } from "../auth/crypto.js";
import type { Config } from "../config.js";
import { type Db, immediate } from "../db/client.js";
import {
  appSettings,
  episodes,
  files,
  items,
  podcastFollows,
  podcasts,
  YOUTUBE_BACKENDS,
  type YoutubeBackendId,
  youtubeBackendState,
  youtubeJobs,
  youtubeSources,
  youtubeVideos,
} from "../db/schema.js";
import { HttpError } from "../http/errors.js";
import type { Logger } from "../lib/logger.js";
import type { Metrics } from "../metrics.js";
import {
  DEFAULT_DOWNLOAD_LIMITS,
  errText,
  feedUrlHash,
  MB,
  type PodcastEnv,
  sortTitleOf,
} from "../podcasts/env.js";
import type { ParsedEpisode, ParsedFeed } from "../podcasts/feed.js";
import { ingestFeed, refreshCover } from "../podcasts/poller.js";
import {
  type AcquireContext,
  type Acquired,
  AcquireFailure,
  type EpisodeAcquirer,
  type Preserve,
} from "../podcasts/preserve.js";
import { checkUrl } from "../podcasts/ssrf.js";
import type { SkipCandidate, SkipSource } from "../skip/sponsorblock.js";
import {
  type AcquireResult,
  BACKEND_WIDE_CODES,
  type ResolvedSource,
  type VideoMeta,
  type YoutubeBackend,
  YoutubeBackendError,
  type YoutubeErrorCode,
} from "./backend.js";
import {
  isChannelId,
  isPlaylistId,
  parseYoutubeInput,
  sourceUrl,
  watchUrl,
  YoutubeInputError,
  type YoutubeKind,
} from "./input.js";
import { createInvidious } from "./invidious.js";
import { createRemoteBackend } from "./remote.js";
import { createWorkers, type FetchWorkers } from "./workers.js";
import {
  createYtdlpLocal,
  createYtdlpTool,
  RELEASE_ALLOW_HOSTS,
  RELEASE_REDIRECT_SUFFIXES,
  spawnRunner,
  type YtdlpRunner,
  type YtdlpTool,
} from "./ytdlp.js";

export { classifyYtdlpFailure, YoutubeBackendError } from "./backend.js";
export { parseYoutubeInput, YoutubeInputError } from "./input.js";
export type { YtdlpRunner } from "./ytdlp.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const SHORT_MAX_MS = 60_000;
const RESOLVE_CACHE_MS = 10 * MIN;
const COOKIES_MAX_BYTES = 256 * 1024;

const K = {
  enabled: "youtube.enabled",
  tosAck: "youtube.tos_ack",
  backend: "youtube.backend",
  invidiousUrl: "youtube.invidious_url",
  cookies: "youtube.cookies",
} as const;
const COOKIES_ID = "youtube";

export interface YoutubeDeps {
  db: Db;
  env: PodcastEnv;
  config: Config;
  secrets: Secrets;
  preserve: Preserve;
  logger: Logger;
  metrics: Metrics;
  now: () => number;
  random: () => number;
  /** Test seam: every yt-dlp invocation. Default: a real, shell-less `spawn`. */
  runner?: YtdlpRunner;
  /** Test seam: backends by id, replacing the built-in ones. */
  backends?: Partial<Record<YoutubeBackendId, YoutubeBackend>>;
  /** A `safeFetch` bound to one Invidious origin (https only, that host only). Absent: Invidious is unavailable. */
  invidiousFetch?: (origin: string) => import("../podcasts/safe-fetch.js").SafeFetch;
  /** Test seam: how long a resolve or listing waits for a remote worker (ms). */
  listWaitMs?: number;
  /** Test seam: cap on concurrent local yt-dlp resolve/list processes (default 2) and the resolve queue wait in ms (default 10 000). */
  workerUpload?: { minBytesPerSec?: number; slowGraceMs?: number; slowCheckMs?: number };
  localGate?: { max?: number; resolveWaitMs?: number; listWaitMs?: number };
  /** Test seam: sleep of the worker long-poll and of the list wait. */
  sleep?: (ms: number) => Promise<void>;
  /** The `safeFetch` for yt-dlp updates (release host allow-list). Absent: updates are refused. */
  fetchRelease?: import("../podcasts/safe-fetch.js").SafeFetch;
  /**
   * A `safeFetch` for a source's cover: https only, bound to the cover's own host (a YouTube image
   * host, or the Invidious instance), redirects only to YouTube's image hosts. Absent: no cover.
   */
  coverFetch?: (host: string) => import("../podcasts/safe-fetch.js").SafeFetch;
}

/** Where YouTube serves avatars and thumbnails: the only redirect targets a cover fetch follows. */
export const COVER_REDIRECT_SUFFIXES = [
  ".ytimg.com",
  ".ggpht.com",
  ".googleusercontent.com",
] as const;

type ListState = { itemId: string; code: string };

/** A short plain-language line for the admin when something is wrong. */
function describeProblem(
  state: { status: string; reason: string | null; blockedUntil: number | null },
  now: number,
): string | null {
  if (state.status === "ok") return null;
  const wait =
    state.blockedUntil && state.blockedUntil > now
      ? ` Downloads are paused for about ${Math.max(1, Math.ceil((state.blockedUntil - now) / MIN))} minutes.`
      : "";
  switch (state.reason) {
    case "bot_check":
      return `YouTube is asking this server to prove it is not a bot.${wait} Adding cookies from a throwaway account, or using another backend, usually fixes it.`;
    case "rate_limited":
      return `YouTube is limiting how fast this server may ask for videos.${wait}`;
    case "extractor_broken":
      return "yt-dlp can't read YouTube right now. An update is probably needed.";
    case "unreachable":
      return "This server can't reach YouTube.";
    default:
      return "YouTube downloads are having trouble.";
  }
}

/** Stable, short code shown on a source whose listing failed. */
const listErrorCode = (e: unknown): string =>
  e instanceof YoutubeBackendError ? e.code : "list_failed";

/**
 * Whether repeated "extractor broken" failures should fetch the latest yt-dlp. Only with
 * SB_YT_AUTO_UPDATE on (like the daily update), on the local backend, with the image's own binary
 * (not an operator's SB_YT_DLP_PATH), and at most every 6 hours.
 */
export function shouldReactiveUpdate(a: {
  autoUpdate: boolean;
  operatorBinary: boolean;
  backend: string;
  brokenStreak: number;
  breakThreshold: number;
  sinceLastMs: number;
}): boolean {
  return (
    a.autoUpdate &&
    !a.operatorBinary &&
    a.backend === "ytdlp_local" &&
    a.brokenStreak >= a.breakThreshold &&
    a.sinceLastMs >= 6 * HOUR
  );
}

export function createYoutube(deps: YoutubeDeps) {
  const { db, config, secrets, preserve, now } = deps;
  const cfg = config.youtube;
  const tmpDir = join(config.tmpDir, "youtube");
  const runner = deps.runner ?? spawnRunner;

  // --- settings ---------------------------------------------------------------------------------

  const getSetting = (key: string): string | undefined =>
    db.select().from(appSettings).where(eq(appSettings.key, key)).get()?.value;
  const putSetting = (key: string, value: string): void => {
    db.insert(appSettings)
      .values({ key, value })
      .onConflictDoUpdate({ target: appSettings.key, set: { value } })
      .run();
  };
  const delSetting = (key: string): void => {
    db.delete(appSettings).where(eq(appSettings.key, key)).run();
  };

  const settings = () => {
    const raw = getSetting(K.backend);
    const backend = (YOUTUBE_BACKENDS as readonly string[]).includes(raw ?? "")
      ? (raw as YoutubeBackendId)
      : "ytdlp_local";
    let tosAck: { userId: string; at: number } | null = null;
    try {
      const v = JSON.parse(getSetting(K.tosAck) ?? "null") as {
        userId?: string;
        at?: number;
      } | null;
      if (v && typeof v.userId === "string" && typeof v.at === "number")
        tosAck = { userId: v.userId, at: v.at };
    } catch {
      tosAck = null;
    }
    return {
      enabled: getSetting(K.enabled) === "1",
      tosAck,
      backend,
      invidiousUrl: getSetting(K.invidiousUrl) ?? null,
    };
  };

  /** Off unless an admin enabled it, and never when the environment forces it off. */
  const isEnabled = (): boolean => !cfg.forceDisabled && deps.env.cfg.enabled && settings().enabled;

  // --- cookies (a sealed secret; never returned) ------------------------------------------------

  /** A Netscape `cookies.txt`: format check only. */
  function validateCookies(text: string): void {
    if (Buffer.byteLength(text) > COOKIES_MAX_BYTES) {
      throw new HttpError(413, "cookies_too_large", "The cookies file is too large.");
    }
    if (text.includes("\0"))
      throw new HttpError(422, "cookies_invalid", "That isn't a cookies.txt file.");
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.replace(/^#HttpOnly_/, ""))
      .filter((l) => l.trim() !== "" && !l.startsWith("#"));
    const ok = lines.length > 0 && lines.every((l) => l.split("\t").length === 7);
    if (!ok) {
      throw new HttpError(
        422,
        "cookies_invalid",
        "That isn't a Netscape-format cookies.txt file (tab-separated, 7 fields per line).",
      );
    }
  }

  const cookiesInfo = (): { source: "env" | "stored" | "none"; setAt: number | null } => {
    if (cfg.cookiesFile) return { source: "env", setAt: null };
    const raw = getSetting(K.cookies);
    if (!raw) return { source: "none", setAt: null };
    try {
      const v = JSON.parse(raw) as { at?: number };
      return { source: "stored", setAt: typeof v.at === "number" ? v.at : null };
    } catch {
      return { source: "none", setAt: null };
    }
  };

  /** Write the cookies to a 0600 file in `dir` (the job dir, removed by the caller). Null: none set. */
  async function cookiesFile(dir: string): Promise<string | null> {
    const path = join(dir, "cookies.txt");
    if (cfg.cookiesFile) {
      try {
        await copyFile(cfg.cookiesFile, path);
        await chmod(path, 0o600);
        return path;
      } catch {
        return null;
      }
    }
    const raw = getSetting(K.cookies);
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as { sealed: string };
      const text = secrets.openCredential(v.sealed, integrationAad(COOKIES_ID, "cookies"));
      await writeFile(path, text, { mode: 0o600 });
      return path;
    } catch (e) {
      deps.logger.warn({ err: errText(e) }, "youtube cookies could not be opened");
      return null;
    }
  }

  // --- backends ---------------------------------------------------------------------------------

  const tool: YtdlpTool = createYtdlpTool({
    cfg,
    dataDir: config.dataDir,
    runner,
    now,
    fetchRelease: deps.fetchRelease,
    tmpDir: config.tmpDir,
  });
  const local = createYtdlpLocal({ cfg, runner, tool, cookies: cookiesFile, tmpDir });
  // The workers are created below (they need the backend state); the remote backend reads them lazily.
  let workers!: FetchWorkers;
  const remote = createRemoteBackend({
    db,
    now,
    anyWorkerOnline: () => workers.anyOnline(),
    anyWorker: () => workers.anyWorker(),
    listWaitMs: deps.listWaitMs ?? 60_000,
    sleep: deps.sleep,
  });
  const invidious = createInvidious({
    cfg,
    baseUrl: () => settings().invidiousUrl,
    fetchFor: (origin) => {
      if (!deps.invidiousFetch) {
        throw new YoutubeBackendError("misconfigured", "Invidious is not available on this server");
      }
      return deps.invidiousFetch(origin);
    },
    mediaLimits: { ...DEFAULT_DOWNLOAD_LIMITS, ...deps.env.downloadLimits },
  });
  const registry = new Map<YoutubeBackendId, YoutubeBackend>([
    ["ytdlp_local", local],
    ["ytdlp_remote", remote],
    ["invidious", invidious],
  ]);
  for (const [id, b] of Object.entries(deps.backends ?? {})) {
    if (b) registry.set(id as YoutubeBackendId, b);
  }
  /** Backends that can run on this server now (the rest answer "not available yet"). */
  const availableBackends = (): YoutubeBackendId[] => [...YOUTUBE_BACKENDS];
  const backend = (): YoutubeBackend => registry.get(settings().backend) ?? local;

  // --- backend state: the circuit breaker --------------------------------------------------------

  const stateRow = (id: YoutubeBackendId) =>
    db.select().from(youtubeBackendState).where(eq(youtubeBackendState.backend, id)).get();

  function saveState(
    id: YoutubeBackendId,
    v: {
      status: "ok" | "blocked" | "degraded";
      reason: string | null;
      blockedUntil: number | null;
      consecutive: number;
    },
  ): void {
    const values = { backend: id, ...v, updatedAt: now() };
    db.insert(youtubeBackendState)
      .values(values)
      .onConflictDoUpdate({ target: youtubeBackendState.backend, set: values })
      .run();
  }

  let brokenStreak = 0;
  let lastReactiveUpdate = 0;

  /** Record a failure of the backend as a whole (not of one video). Returns `blockedUntil` when blocked. */
  function noteFailure(
    id: YoutubeBackendId,
    code: YoutubeErrorCode,
    retryAfterSec?: number,
  ): number | null {
    const prev = stateRow(id);
    const t = now();
    if (code === "bot_check" || code === "rate_limited") {
      const n = (prev?.status === "blocked" ? prev.consecutive : 0) + 1;
      const base = code === "bot_check" ? 15 * MIN : 5 * MIN;
      let wait = Math.min(base * 2 ** (n - 1), 6 * HOUR) * (0.8 + 0.4 * deps.random());
      if (retryAfterSec !== undefined)
        wait = Math.max(wait, Math.min(retryAfterSec * 1000, 6 * HOUR));
      const until = Math.round(t + wait);
      saveState(id, { status: "blocked", reason: code, blockedUntil: until, consecutive: n });
      return until;
    }
    if (code === "extractor_broken") {
      brokenStreak++;
      saveState(id, {
        status: "degraded",
        reason: code,
        blockedUntil: null,
        consecutive: prev?.consecutive ?? 0,
      });
      // With SB_YT_AUTO_UPDATE off the yt-dlp pinned in the image keeps running: the backend only
      // shows as degraded until an admin presses "Update now".
      if (
        shouldReactiveUpdate({
          autoUpdate: cfg.autoUpdate,
          operatorBinary: Boolean(cfg.ytdlpPath),
          backend: id,
          brokenStreak,
          breakThreshold: cfg.breakThreshold,
          sinceLastMs: t - lastReactiveUpdate,
        })
      ) {
        lastReactiveUpdate = t;
        void updateYtdlp("reactive").catch((err) => {
          deps.logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            "yt-dlp update failed",
          );
        });
      }
    } else if (code === "network" || code === "timeout") {
      saveState(id, {
        status: "degraded",
        reason: "unreachable",
        blockedUntil: null,
        consecutive: prev?.consecutive ?? 0,
      });
    }
    return null;
  }

  function noteSuccess(id: YoutubeBackendId): void {
    brokenStreak = 0;
    const prev = stateRow(id);
    if (prev?.status !== "ok" || prev.consecutive !== 0) {
      saveState(id, { status: "ok", reason: null, blockedUntil: null, consecutive: 0 });
    }
  }

  /** When the backend may be used again, or null when it can be used now. */
  function blockedUntil(id: YoutubeBackendId): number | null {
    const s = stateRow(id);
    return s?.status === "blocked" && s.blockedUntil !== null && s.blockedUntil > now()
      ? s.blockedUntil
      : null;
  }

  // Spacing and the hourly cap of downloads (per process; a restart only makes them more lenient).
  const startedAt: number[] = [];
  let lastStart = 0;
  function downloadGate(): number | null {
    const t = now();
    const hourAgo = t - HOUR;
    while (startedAt.length > 0 && (startedAt[0] as number) <= hourAgo) startedAt.shift();
    if (startedAt.length >= cfg.maxDownloadsPerHour) return (startedAt[0] as number) + HOUR;
    const gap = cfg.minIntervalSeconds * 1000 * (0.5 + deps.random());
    if (lastStart > 0 && t < lastStart + gap) return Math.ceil(lastStart + gap);
    return null;
  }

  // --- yt-dlp updates ----------------------------------------------------------------------------

  async function updateYtdlp(why: "manual" | "daily" | "reactive") {
    const outcome = await tool.update();
    deps.metrics.youtubeYtdlpUpdates.inc({ outcome });
    deps.logger.info({ outcome, why }, "yt-dlp update");
    if (outcome === "ok") brokenStreak = 0;
    return outcome;
  }

  // --- listing -----------------------------------------------------------------------------------

  const resolveCache = new Map<string, { at: number; src: ResolvedSource }>();

  function mapBackendError(e: unknown): HttpError {
    if (e instanceof HttpError) return e;
    if (e instanceof YoutubeBackendError) {
      if (e.code === "bot_check" || e.code === "rate_limited") {
        return new HttpError(
          503,
          "youtube_blocked",
          "YouTube is blocking this server right now. Try again later.",
        );
      }
      if (e.code === "worker_offline") {
        return new HttpError(
          503,
          "youtube_worker_offline",
          "No fetch worker is online to look that up. Try again in a minute.",
        );
      }
      if (e.code === "not_available_yet") {
        return new HttpError(
          409,
          "youtube_backend_unavailable",
          "That YouTube backend is not available yet.",
        );
      }
      if (e.code === "misconfigured") {
        return new HttpError(
          503,
          "youtube_backend_unavailable",
          "YouTube downloads aren't set up on this server.",
        );
      }
      if (e.code === "video_unavailable" || e.code === "list_failed") {
        return new HttpError(
          422,
          "youtube_source_not_found",
          "That channel or playlist couldn't be found.",
        );
      }
    }
    return new HttpError(502, "youtube_failed", "YouTube couldn't be reached.");
  }

  // A global cap on local yt-dlp resolve/list processes, so a burst of requests cannot fork without
  // bound. Others queue for a bounded time, then get 503 with `Retry-After`.
  const gateMax = deps.localGate?.max ?? 2;
  const gateResolveWaitMs = deps.localGate?.resolveWaitMs ?? 10_000;
  const gateListWaitMs = deps.localGate?.listWaitMs ?? 120_000;
  let gateActive = 0;
  const gateQueue: Array<() => void> = [];

  async function acquireGate(waitMs: number): Promise<() => void> {
    const release = () => {
      const next = gateQueue.shift();
      if (next) next();
      else gateActive--;
    };
    if (gateActive < gateMax) {
      gateActive++;
      return release;
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter = () => {
        clearTimeout(timer);
        resolve(release);
      };
      const timer = setTimeout(() => {
        const i = gateQueue.indexOf(waiter);
        if (i >= 0) gateQueue.splice(i, 1);
        reject(
          new HttpError(
            503,
            "youtube_busy",
            "Too many YouTube lookups are running. Try again in a few seconds.",
            { "retry-after": "10" },
          ),
        );
      }, waitMs);
      gateQueue.push(waiter);
    });
  }

  /** Run a backend call, feeding the circuit breaker. */
  async function guarded<T>(
    fn: (b: YoutubeBackend) => Promise<T>,
    kind: "resolve" | "list" = "resolve",
  ): Promise<T> {
    const b = backend();
    const until = blockedUntil(b.id);
    if (until !== null) throw new YoutubeBackendError("bot_check", "backend blocked");
    const release =
      b.id === "ytdlp_local"
        ? await acquireGate(kind === "list" ? gateListWaitMs : gateResolveWaitMs)
        : null;
    try {
      const r = await fn(b);
      noteSuccess(b.id);
      return r;
    } catch (e) {
      if (e instanceof YoutubeBackendError) noteFailure(b.id, e.code, e.retryAfterSec);
      throw e;
    } finally {
      release?.();
    }
  }

  async function resolve(inputText: string): Promise<ResolvedSource> {
    let parsed: ReturnType<typeof parseYoutubeInput>;
    try {
      parsed = parseYoutubeInput(inputText);
    } catch (e) {
      if (e instanceof YoutubeInputError) {
        throw new HttpError(422, e.code, e.message);
      }
      throw e;
    }
    const key = parsed.kind === "handle" ? `h:${parsed.handle}` : `${parsed.kind}:${parsed.id}`;
    const hit = resolveCache.get(key);
    if (hit && now() - hit.at < RESOLVE_CACHE_MS) return hit.src;
    try {
      const src = await guarded((b) => b.resolveSource(parsed));
      resolveCache.set(key, { at: now(), src });
      if (resolveCache.size > 200) resolveCache.delete(resolveCache.keys().next().value as string);
      return src;
    } catch (e) {
      throw mapBackendError(e);
    }
  }

  interface Classified {
    meta: VideoMeta;
    status: "kept" | "skipped_short" | "skipped_long" | "skipped_live";
    isShort: boolean;
  }

  /** Shorts, length and live status decide what becomes an episode (spec 9.4). */
  function classify(
    metas: VideoMeta[],
    o: { skipShorts: boolean; maxMinutes: number | null },
  ): Classified[] {
    return metas.map((meta) => {
      const isShort = meta.durationMs !== null && meta.durationMs <= SHORT_MAX_MS;
      let status: Classified["status"] = "kept";
      if (meta.liveStatus === "live" || meta.liveStatus === "upcoming") status = "skipped_live";
      else if (o.skipShorts && isShort) status = "skipped_short";
      else if (
        o.maxMinutes !== null &&
        meta.durationMs !== null &&
        meta.durationMs > o.maxMinutes * MIN
      ) {
        status = "skipped_long";
      }
      return { meta, status, isShort };
    });
  }

  /**
   * Turn a listing into episodes and `youtube_videos` rows, in one transaction. Idempotent: a video
   * already seen keeps its episode (guid `yt:<id>`); a skipped one is re-evaluated, so raising the
   * length limit or turning the Shorts filter off lets it in on the next listing.
   */
  function applyListing(
    itemId: string,
    metas: VideoMeta[],
    o: { initial: boolean },
  ): { newIds: string[]; kept: number; skipped: number } | null {
    const src = db.select().from(youtubeSources).where(eq(youtubeSources.itemId, itemId)).get();
    const show = db
      .select({
        title: items.title,
        libraryId: items.libraryId,
        author: podcasts.author,
        description: podcasts.description,
        language: podcasts.language,
        siteUrl: podcasts.siteUrl,
        explicit: podcasts.explicit,
      })
      .from(items)
      .innerJoin(podcasts, eq(podcasts.itemId, items.id))
      .where(eq(items.id, itemId))
      .get();
    if (!src || !show) return null;
    const t = now();
    const classified = classify(metas, { skipShorts: src.skipShorts, maxMinutes: src.maxMinutes });
    return immediate(db, (tx) => {
      const existingGuids = new Set(
        tx
          .select({ guid: episodes.guid })
          .from(episodes)
          .where(eq(episodes.podcastItemId, itemId))
          .all()
          .map((r) => r.guid),
      );
      const seen = new Map(
        tx
          .select()
          .from(youtubeVideos)
          .where(eq(youtubeVideos.itemId, itemId))
          .all()
          .map((r) => [r.videoId, r]),
      );
      // A video that already has an episode, or that is gone from YouTube, is not re-evaluated.
      const live = classified.filter((c) => {
        const prev = seen.get(c.meta.id);
        return !(
          prev &&
          (prev.status === "unavailable" || (prev.status === "kept" && prev.episodeId))
        );
      });
      // A kept video that never had a date (an episode from before listings carried one) takes the
      // first estimate; an existing date, and an exact one above all, is never moved by a listing.
      for (const c of classified) {
        const prev = seen.get(c.meta.id);
        if (
          prev?.status === "kept" &&
          prev.episodeId &&
          prev.uploadedAt === null &&
          c.meta.uploadedAt
        ) {
          tx.update(youtubeVideos)
            .set({ uploadedAt: c.meta.uploadedAt })
            .where(and(eq(youtubeVideos.itemId, itemId), eq(youtubeVideos.videoId, c.meta.id)))
            .run();
          tx.update(episodes)
            .set({ pubDate: c.meta.uploadedAt })
            .where(eq(episodes.id, prev.episodeId))
            .run();
        }
      }
      const keptNow = live.filter((c) => c.status === "kept");
      const parsed: ParsedEpisode[] = keptNow.map((c, i) => {
        const isNew = !existingGuids.has(`yt:${c.meta.id}`);
        const prevDate = seen.get(c.meta.id)?.uploadedAt ?? null;
        return {
          guid: `yt:${c.meta.id}`,
          title: c.meta.title,
          description: null,
          // Listings give an approximate date (the exact one arrives with the download and replaces
          // it). It is taken once: a later listing's estimate drifts, so it never moves a date. When
          // there is none, new episodes keep the listing order (newest first) by `now - index`.
          pubDate: isNew
            ? (c.meta.uploadedAt ?? t - i * 1000)
            : prevDate === null
              ? c.meta.uploadedAt
              : null,
          durationMs: c.meta.durationMs,
          season: null,
          number: null,
          episodeType: "full",
          explicit: show.explicit,
          enclosureUrl: watchUrl(c.meta.id),
          enclosureType: null,
          enclosureSize: null,
          mediaKind: src.audioOnly ? "audio" : "video",
        };
      });
      const feed: ParsedFeed = {
        title: show.title,
        author: show.author,
        description: show.description,
        language: show.language,
        siteUrl: show.siteUrl,
        explicit: show.explicit,
        coverUrl: null,
        ttlMinutes: null,
        episodes: parsed,
        unsupported: 0,
        warnings: [],
        itemCount: metas.length,
      };
      const { newIds } = ingestFeed(deps.env, tx, {
        itemId,
        libraryId: show.libraryId,
        feed,
        storageMode: "preserve",
        queueNew: true,
        initial: o.initial,
      });
      const epByGuid = new Map(
        tx
          .select({ id: episodes.id, guid: episodes.guid })
          .from(episodes)
          .where(eq(episodes.podcastItemId, itemId))
          .all()
          .map((r) => [r.guid, r.id]),
      );
      for (const c of live) {
        const episodeId = c.status === "kept" ? (epByGuid.get(`yt:${c.meta.id}`) ?? null) : null;
        const row = {
          videoId: c.meta.id,
          itemId,
          episodeId,
          status: c.status,
          durationMs: c.meta.durationMs,
          isShort: c.isShort,
          liveStatus: c.meta.liveStatus,
          uploadedAt: c.meta.uploadedAt,
        };
        const prevRow = seen.get(c.meta.id);
        // An exact date (from the download) is never replaced by a listing's estimate.
        const keepDate =
          prevRow !== undefined && (prevRow.uploadedExact || prevRow.uploadedAt !== null);
        if (seen.has(c.meta.id)) {
          tx.update(youtubeVideos)
            .set({
              episodeId,
              status: c.status,
              durationMs: c.meta.durationMs,
              isShort: c.isShort,
              liveStatus: c.meta.liveStatus,
              ...(keepDate ? {} : { uploadedAt: c.meta.uploadedAt }),
            })
            .where(and(eq(youtubeVideos.itemId, itemId), eq(youtubeVideos.videoId, c.meta.id)))
            .run();
        } else {
          tx.insert(youtubeVideos).values(row).run();
        }
      }
      tx.update(youtubeSources)
        .set({ lastListedAt: t, listError: null })
        .where(eq(youtubeSources.itemId, itemId))
        .run();
      // The generic feed poller never sees a YouTube show (no next poll, always "ok").
      tx.update(podcasts)
        .set({
          nextPollAt: null,
          lastPolledAt: t,
          lastSuccessAt: t,
          feedStatus: "ok",
          lastError: null,
          consecutiveFailures: 0,
        })
        .where(eq(podcasts.itemId, itemId))
        .run();
      tx.delete(youtubeJobs)
        .where(and(eq(youtubeJobs.kind, "list"), eq(youtubeJobs.itemId, itemId)))
        .run();
      return {
        newIds,
        kept: keptNow.length,
        skipped: live.length - keptNow.length,
      };
    });
  }

  /** The show's cover: the channel avatar or the playlist thumbnail, stored like an RSS cover. Best effort. */
  async function storeCover(itemId: string, url: string | null): Promise<void> {
    if (!url || !deps.coverFetch) return;
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      return;
    }
    // Not the general podcast fetch (any public host, http too, on every redirect hop).
    await refreshCover({ ...deps.env, fetch: deps.coverFetch(host) }, itemId, url);
  }

  const coverTried = new Map<string, number>();
  /** A show without a cover (the first try failed, or it predates this) asks again, at most daily. */
  async function ensureCover(itemId: string): Promise<void> {
    const row = db
      .select({ art: items.coverArtId, kind: youtubeSources.kind, id: youtubeSources.sourceId })
      .from(items)
      .innerJoin(youtubeSources, eq(youtubeSources.itemId, items.id))
      .where(eq(items.id, itemId))
      .get();
    if (!row || row.art !== null) return;
    const t = now();
    if (t - (coverTried.get(itemId) ?? 0) < 24 * HOUR) return;
    coverTried.set(itemId, t);
    try {
      const r = await resolve(
        row.kind === "channel"
          ? `https://www.youtube.com/channel/${row.id}`
          : `https://www.youtube.com/playlist?list=${row.id}`,
      );
      await storeCover(itemId, r.coverUrl ?? null);
    } catch {
      // resolving is optional here; the next day tries again
    }
  }

  const inflight = new Map<string, Promise<ListState | null>>();

  /** List one source and apply it. Failures are recorded on the source (and in the status), not thrown. */
  function listSource(itemId: string, o: { initial?: boolean } = {}): Promise<ListState | null> {
    const running = inflight.get(itemId);
    if (running) return running;
    const p = listSourceNow(itemId, o.initial ?? false).finally(() => inflight.delete(itemId));
    inflight.set(itemId, p);
    return p;
  }

  async function listSourceNow(itemId: string, initial: boolean): Promise<ListState | null> {
    const src = db.select().from(youtubeSources).where(eq(youtubeSources.itemId, itemId)).get();
    if (!src || !isEnabled()) return null;
    const fail = (code: string): ListState => {
      const t = now();
      db.update(youtubeSources)
        .set({ lastListedAt: t, listError: code })
        .where(eq(youtubeSources.itemId, itemId))
        .run();
      db.delete(youtubeJobs)
        .where(and(eq(youtubeJobs.kind, "list"), eq(youtubeJobs.itemId, itemId)))
        .run();
      db.insert(youtubeJobs)
        .values({
          id: randomUUID(),
          kind: "list",
          itemId,
          backend: backend().id,
          state: "failed",
          nextAt: t,
          errorCode: code,
          createdAt: t,
          updatedAt: t,
        })
        .run();
      deps.metrics.youtubeSourcePolls.inc({
        outcome: code === "bot_check" || code === "rate_limited" ? code : "error",
      });
      return { itemId, code };
    };
    const until = blockedUntil(backend().id);
    if (until !== null) {
      // Do not ask while blocked; the source shows why.
      return fail("bot_check");
    }
    let metas: VideoMeta[];
    try {
      metas = await guarded(
        (b) =>
          b.listVideos(
            { kind: src.kind, id: src.sourceId },
            {
              limit: Math.max(cfg.listLimit, src.backfillCount),
            },
          ),
        "list",
      );
    } catch (e) {
      return fail(listErrorCode(e));
    }
    const applied = applyListing(itemId, metas, { initial });
    if (!applied) return null;
    deps.metrics.youtubeSourcePolls.inc({ outcome: "ok" });
    if (initial) preserve.backfill(itemId, Math.min(src.backfillCount, cfg.backfillMax));
    preserve.evaluateFeed(itemId);
    preserve.kick();
    return null;
  }

  /** Sources due for a listing, oldest first (never faster than `SB_YT_POLL_MIN_MINUTES`). */
  function dueSources(limit: number): string[] {
    const t = now();
    return db
      .select({
        itemId: youtubeSources.itemId,
        last: youtubeSources.lastListedAt,
        interval: podcasts.pollIntervalMinutes,
      })
      .from(youtubeSources)
      .innerJoin(podcasts, eq(podcasts.itemId, youtubeSources.itemId))
      .all()
      .filter(
        (r) => r.last === null || t - r.last >= Math.max(cfg.pollMinMinutes, r.interval) * MIN,
      )
      .sort((a, b) => (a.last ?? 0) - (b.last ?? 0))
      .slice(0, limit)
      .map((r) => r.itemId);
  }

  // --- adding a source ---------------------------------------------------------------------------

  const sourceKeyFor = (kind: YoutubeKind, id: string) => `yt:${kind}:${id}`;

  function requireEnabled(): void {
    if (!isEnabled()) {
      throw new HttpError(
        409,
        "youtube_disabled",
        "YouTube sources are turned off on this server.",
      );
    }
  }

  async function add(
    actorUserId: string | null,
    lib: { id: string },
    input: {
      source: YoutubeSourceInput;
      retention: { kind: "all" | "last_n" | "days"; value: number | null };
    },
  ): Promise<{ podcastId: string; host: string }> {
    requireEnabled();
    const s = input.source;
    if (s.kind === "channel" ? !isChannelId(s.id) : !isPlaylistId(s.id)) {
      throw new HttpError(
        422,
        "youtube_input_invalid",
        "That doesn't look like a YouTube channel or playlist.",
      );
    }
    const opts = {
      audioOnly: s.options?.audioOnly ?? true,
      maxMinutes: s.options?.maxMinutes ?? null,
      skipShorts: s.options?.skipShorts ?? true,
      backfill: s.options?.backfill ?? 10,
    };
    if (opts.backfill > cfg.backfillMax) {
      throw new HttpError(400, "invalid_request", `backfill: at most ${cfg.backfillMax} episodes`);
    }
    const total = db.select({ n: sql<number>`count(*)` }).from(youtubeSources).get()?.n ?? 0;
    if (total >= cfg.maxSources) {
      throw new HttpError(
        409,
        "youtube_channel_limit",
        "This server follows as many YouTube sources as it allows.",
      );
    }
    const sourceKey = sourceKeyFor(s.kind, s.id);
    const dup = db
      .select({ id: items.id })
      .from(items)
      .where(and(eq(items.libraryId, lib.id), eq(items.sourceKey, sourceKey)))
      .get();
    if (dup)
      throw new HttpError(409, "already_subscribed", "already added", {}, { podcastId: dup.id });

    const resolved = await resolve(
      s.kind === "channel"
        ? `https://www.youtube.com/channel/${s.id}`
        : `https://www.youtube.com/playlist?list=${s.id}`,
    );
    const url = sourceUrl(s.kind, s.id);
    const t = now();
    const itemId = randomUUID();
    immediate(db, (tx) => {
      tx.insert(items)
        .values({
          id: itemId,
          libraryId: lib.id,
          kind: "podcast",
          sourceKey,
          title: resolved.title,
          sortTitle: sortTitleOf(resolved.title),
          fingerprint: "",
          addedAt: t,
          updatedAt: t,
        })
        .run();
      tx.insert(podcasts)
        .values({
          itemId,
          feedUrl: url,
          feedUrlHash: feedUrlHash(url),
          storageMode: "preserve",
          retentionKind: input.retention.kind,
          retentionValue: input.retention.value,
          keepVideo: !opts.audioOnly,
          pollIntervalMinutes: deps.env.cfg.pollMinutes,
          siteUrl: url.replace(/\/videos$/, ""),
          lastPolledAt: t,
          feedStatus: "ok",
          createdBy: actorUserId,
          addedBy: actorUserId,
          createdAt: t,
        })
        .run();
      tx.insert(youtubeSources)
        .values({
          itemId,
          kind: s.kind,
          sourceId: s.id,
          handle: resolved.handle,
          audioOnly: opts.audioOnly,
          maxMinutes: opts.maxMinutes,
          skipShorts: opts.skipShorts,
          backfillCount: opts.backfill,
        })
        .run();
      if (actorUserId) {
        tx.insert(podcastFollows)
          .values({ userId: actorUserId, podcastItemId: itemId, createdAt: t })
          .run();
      }
    });
    // The first listing, with its backfill. A failure is recorded on the source for the admin and the
    // manager; the show exists and the next scheduled listing retries.
    await listSource(itemId, { initial: true });
    await storeCover(itemId, resolved.coverUrl ?? null);
    return { podcastId: itemId, host: "youtube.com" };
  }

  function patchOptions(
    itemId: string,
    p: {
      audioOnly?: boolean;
      maxMinutes?: number | null;
      skipShorts?: boolean;
      backfill?: number;
    },
  ): boolean {
    const src = db.select().from(youtubeSources).where(eq(youtubeSources.itemId, itemId)).get();
    if (!src) return false;
    if (p.backfill !== undefined && p.backfill > cfg.backfillMax) {
      throw new HttpError(400, "invalid_request", `backfill: at most ${cfg.backfillMax} episodes`);
    }
    immediate(db, (tx) => {
      tx.update(youtubeSources)
        .set({
          ...(p.audioOnly !== undefined ? { audioOnly: p.audioOnly } : {}),
          ...(p.maxMinutes !== undefined ? { maxMinutes: p.maxMinutes } : {}),
          ...(p.skipShorts !== undefined ? { skipShorts: p.skipShorts } : {}),
          ...(p.backfill !== undefined ? { backfillCount: p.backfill } : {}),
        })
        .where(eq(youtubeSources.itemId, itemId))
        .run();
      if (p.audioOnly !== undefined) {
        tx.update(podcasts)
          .set({ keepVideo: !p.audioOnly })
          .where(eq(podcasts.itemId, itemId))
          .run();
      }
    });
    // Re-evaluate skipped videos on the next listing, and queue what a bigger backfill asks for.
    db.update(youtubeSources)
      .set({ lastListedAt: null })
      .where(eq(youtubeSources.itemId, itemId))
      .run();
    if (p.backfill !== undefined && p.backfill > 0) preserve.backfill(itemId, p.backfill);
    return true;
  }

  // --- the acquire step of the preserve worker ---------------------------------------------------

  const jobBase = (episodeId: string) =>
    db
      .select()
      .from(youtubeJobs)
      .where(
        and(
          eq(youtubeJobs.episodeId, episodeId),
          eq(youtubeJobs.kind, "audio"),
          inArray(youtubeJobs.state, ["queued", "failed"]),
        ),
      )
      .get();

  function saveJob(
    episodeId: string,
    videoId: string,
    b: YoutubeBackendId,
    v: {
      state: "queued" | "done" | "failed";
      botRetries: number;
      errorCode: string | null;
      nextAt: number;
      bytes?: number;
    },
  ): void {
    const t = now();
    const prev = jobBase(episodeId);
    if (prev) {
      db.update(youtubeJobs)
        .set({
          state: v.state,
          botRetries: v.botRetries,
          errorCode: v.errorCode,
          nextAt: v.nextAt,
          attempts: prev.attempts + 1,
          receivedBytes: v.bytes ?? prev.receivedBytes,
          updatedAt: t,
        })
        .where(eq(youtubeJobs.id, prev.id))
        .run();
      return;
    }
    db.insert(youtubeJobs)
      .values({
        id: randomUUID(),
        kind: "audio",
        episodeId,
        videoId,
        backend: b,
        state: v.state,
        attempts: 1,
        botRetries: v.botRetries,
        nextAt: v.nextAt,
        errorCode: v.errorCode,
        receivedBytes: v.bytes ?? 0,
        createdAt: t,
        updatedAt: t,
      })
      .run();
  }

  /** The video's own upload date replaces the listing's estimate, on the video row and the episode. */
  function setExactDate(episodeId: string, uploadedAt: number): void {
    immediate(db, (tx) => {
      tx.update(youtubeVideos)
        .set({ uploadedAt, uploadedExact: true })
        .where(eq(youtubeVideos.episodeId, episodeId))
        .run();
      tx.update(episodes)
        .set({ pubDate: uploadedAt, updatedAt: now() })
        .where(eq(episodes.id, episodeId))
        .run();
    });
  }

  const setVideoStatus = (
    episodeId: string,
    status: "unavailable" | "skipped_long" | "skipped_live",
  ) => {
    db.update(youtubeVideos).set({ status }).where(eq(youtubeVideos.episodeId, episodeId)).run();
  };

  /** The acquirer of a YouTube episode; null for every other episode. */
  function acquirerFor(episodeId: string): EpisodeAcquirer | null {
    const row = db
      .select({
        videoId: youtubeVideos.videoId,
        audioOnly: youtubeSources.audioOnly,
        maxMinutes: youtubeSources.maxMinutes,
      })
      .from(youtubeVideos)
      .innerJoin(youtubeSources, eq(youtubeSources.itemId, youtubeVideos.itemId))
      .where(eq(youtubeVideos.episodeId, episodeId))
      .get();
    if (!row) return null;
    return (ctx) => acquire(episodeId, row, ctx);
  }

  async function acquire(
    episodeId: string,
    row: { videoId: string; audioOnly: boolean; maxMinutes: number | null },
    ctx: AcquireContext,
  ): Promise<Acquired> {
    if (!isEnabled()) throw new AcquireFailure("youtube_disabled", false, now() + HOUR);
    const b = backend();
    // A remote worker is gated when it claims, not here: this only (re)creates and reads the job.
    const until = blockedUntil(b.id) ?? (b.id === "ytdlp_remote" ? null : downloadGate());
    if (until !== null)
      throw new AcquireFailure(
        blockedUntil(b.id) !== null ? "backend_blocked" : "youtube_wait",
        false,
        until,
      );
    const prevJob = jobBase(episodeId);
    const botRetries = prevJob?.botRetries ?? 0;
    const t0 = now();
    if (b.id !== "ytdlp_remote") {
      lastStart = t0;
      startedAt.push(t0);
    }
    let result: AcquireResult;
    try {
      result = await b.acquireAudio(
        {
          episodeId,
          videoId: row.videoId,
          audioOnly: ctx.keepVideo ? false : row.audioOnly,
          maxMinutes: row.maxMinutes,
          maxBytes: Math.min(ctx.maxBytes, cfg.maxMb * MB),
        },
        ctx.dir,
      );
    } catch (e) {
      throw await onAcquireError(b.id, episodeId, row.videoId, botRetries, e);
    }
    if (result.kind === "pending") return result;
    noteSuccess(b.id);
    if (result.uploadedAt) setExactDate(episodeId, result.uploadedAt);
    const size = await stat(result.path).then(
      (s) => s.size,
      () => 0,
    );
    deps.metrics.youtubeJobs.inc({ backend: b.id, outcome: "ok" });
    deps.metrics.youtubeJobDuration.observe({ backend: b.id }, (now() - t0) / 1000);
    deps.metrics.youtubeFetchBytes.inc({ backend: b.id }, size);
    saveJob(episodeId, row.videoId, b.id, {
      state: "done",
      botRetries: 0,
      errorCode: null,
      nextAt: now(),
      bytes: size,
    });
    return { kind: "file", path: result.path };
  }

  async function onAcquireError(
    id: YoutubeBackendId,
    episodeId: string,
    videoId: string,
    botRetries: number,
    e: unknown,
  ): Promise<Error> {
    if (!(e instanceof YoutubeBackendError)) {
      deps.metrics.youtubeJobs.inc({ backend: id, outcome: "failed" });
      return e instanceof Error ? e : new Error(String(e));
    }
    const t = now();
    const count = (outcome: string) => deps.metrics.youtubeJobs.inc({ backend: id, outcome });
    const code = e.code;
    deps.logger.warn({ code, detail: e.detail }, "youtube fetch failed");
    if (BACKEND_WIDE_CODES.has(code)) {
      const until = noteFailure(id, code, e.retryAfterSec) ?? t + 15 * MIN;
      count(code);
      if (botRetries + 1 > cfg.botRetryMax) {
        saveJob(episodeId, videoId, id, {
          state: "failed",
          botRetries: botRetries + 1,
          errorCode: code,
          nextAt: until,
        });
        return new AcquireFailure(code, true);
      }
      saveJob(episodeId, videoId, id, {
        state: "queued",
        botRetries: botRetries + 1,
        errorCode: code,
        nextAt: until,
      });
      return new AcquireFailure(code, false, until);
    }
    noteFailure(id, code);
    switch (code) {
      case "video_unavailable":
        setVideoStatus(episodeId, "unavailable");
        count("unavailable");
        saveJob(episodeId, videoId, id, {
          state: "failed",
          botRetries,
          errorCode: code,
          nextAt: t,
        });
        return new AcquireFailure(code, true);
      case "too_long":
      case "too_large":
        setVideoStatus(episodeId, "skipped_long");
        count("too_long");
        saveJob(episodeId, videoId, id, {
          state: "failed",
          botRetries,
          errorCode: code,
          nextAt: t,
        });
        return new AcquireFailure(code, true);
      case "live_not_ended":
        setVideoStatus(episodeId, "skipped_live");
        return new AcquireFailure(code, false, t + HOUR);
      case "not_available_yet":
      case "misconfigured":
        return new AcquireFailure(code, false, t + 30 * MIN);
      case "no_audio": {
        const attempts =
          db
            .select({ n: episodes.preserveAttempts })
            .from(episodes)
            .where(eq(episodes.id, episodeId))
            .get()?.n ?? 0;
        count("failed");
        saveJob(episodeId, videoId, id, {
          state: attempts >= 2 ? "failed" : "queued",
          botRetries,
          errorCode: code,
          nextAt: t,
        });
        return new AcquireFailure(code, attempts >= 2);
      }
      default:
        count(code === "extractor_broken" ? "extractor_broken" : "network");
        saveJob(episodeId, videoId, id, {
          state: "queued",
          botRetries,
          errorCode: code,
          nextAt: t,
        });
        return new AcquireFailure(code, false);
    }
  }

  preserve.setAcquirer(acquirerFor);

  // --- remote fetch workers (spec 10) --------------------------------------------------------------

  workers = createWorkers({
    db,
    cfg,
    now,
    random: deps.random,
    metrics: deps.metrics,
    uploadDir: join(tmpDir, "uploads"),
    sleep: deps.sleep,
    uploadMinBytesPerSec: deps.workerUpload?.minBytesPerSec,
    uploadSlowGraceMs: deps.workerUpload?.slowGraceMs,
    uploadSlowCheckMs: deps.workerUpload?.slowCheckMs,
    hooks: {
      active: () => isEnabled() && settings().backend === "ytdlp_remote",
      blockedUntil: () => blockedUntil("ytdlp_remote"),
      noteFailure: (code, retryAfterSec) => noteFailure("ytdlp_remote", code, retryAfterSec),
      noteSuccess: () => noteSuccess("ytdlp_remote"),
      gate: downloadGate,
      noteStart: () => {
        const t = now();
        lastStart = t;
        startedAt.push(t);
      },
      audioOptions(episodeId) {
        const o = workers.sourceOptions(episodeId);
        if (!o) return null;
        return {
          videoId: o.videoId,
          audioOnly: o.audioOnly && !o.keepVideo,
          maxBytes: Math.min(deps.env.cfg.maxEpisodeMb, cfg.maxMb) * MB,
          maxMinutes: o.maxMinutes,
          expectedDurationMs: o.durationMs,
        };
      },
      finish: (a) => preserve.finishUploaded(a),
      setExactDate,
      nudge(episodeId) {
        db.update(episodes)
          .set({ preserveNextAt: now() })
          .where(and(eq(episodes.id, episodeId), eq(episodes.preserveState, "queued")))
          .run();
        preserve.kick();
      },
    },
  });

  // --- SponsorBlock source (Stage 1 hook) --------------------------------------------------------

  /**
   * `segments_checked_at` holds when the video is next due (what `checked(c, nextAt)` receives); null
   * means never checked. Only kept videos whose episode has a healthy file are offered.
   */
  const skipSource: SkipSource = {
    due(t: number): SkipCandidate[] {
      return db
        .select({
          videoId: youtubeVideos.videoId,
          fileId: files.id,
          durationMs: files.durationMs,
          uploadedAt: youtubeVideos.uploadedAt,
        })
        .from(youtubeVideos)
        .innerJoin(episodes, eq(episodes.id, youtubeVideos.episodeId))
        .innerJoin(files, eq(files.id, episodes.fileId))
        .where(
          and(
            eq(youtubeVideos.status, "kept"),
            isNull(files.missingSince),
            eq(files.probeStatus, "ok"),
            or(isNull(youtubeVideos.segmentsCheckedAt), lte(youtubeVideos.segmentsCheckedAt, t)),
          ),
        )
        .orderBy(
          sql`${youtubeVideos.segmentsCheckedAt} IS NOT NULL`,
          youtubeVideos.segmentsCheckedAt,
        )
        .all()
        .filter((r) => r.durationMs !== null)
        .map((r) => ({
          videoId: r.videoId,
          fileId: r.fileId,
          durationMs: r.durationMs as number,
          uploadedAt: r.uploadedAt,
        }));
    },
    checked(c: SkipCandidate, nextAt: number): void {
      db.update(youtubeVideos)
        .set({ segmentsCheckedAt: nextAt })
        .where(
          and(
            eq(youtubeVideos.videoId, c.videoId),
            inArray(
              youtubeVideos.episodeId,
              db.select({ id: episodes.id }).from(episodes).where(eq(episodes.fileId, c.fileId)),
            ),
          ),
        )
        .run();
    },
    videoOfEpisode(episodeId: string) {
      const r = db
        .select({ videoId: youtubeVideos.videoId, fileId: episodes.fileId })
        .from(youtubeVideos)
        .innerJoin(episodes, eq(episodes.id, youtubeVideos.episodeId))
        .where(eq(youtubeVideos.episodeId, episodeId))
        .get();
      return r?.fileId ? { videoId: r.videoId, fileId: r.fileId } : null;
    },
  };

  // --- admin ------------------------------------------------------------------------------------

  function putSettings(
    actorUserId: string,
    put: {
      enabled?: boolean;
      tosAck?: boolean;
      backend?: YoutubeBackendId;
      invidiousUrl?: string | null;
    },
  ): {
    enabled: boolean;
    backend: YoutubeBackendId;
    changed: ("enabled" | "backend" | "invidiousUrl")[];
  } {
    const cur = settings();
    const changed: ("enabled" | "backend" | "invidiousUrl")[] = [];
    if (put.backend !== undefined && !availableBackends().includes(put.backend)) {
      throw new HttpError(
        409,
        "youtube_backend_unavailable",
        "That YouTube backend is not available yet.",
      );
    }
    if (put.enabled === true && !(put.tosAck === true)) {
      throw new HttpError(
        400,
        "tos_ack_required",
        "Enabling YouTube needs you to acknowledge YouTube's terms of service.",
      );
    }
    let invidious: string | null | undefined;
    if (put.invidiousUrl !== undefined) {
      if (put.invidiousUrl === null || put.invidiousUrl === "") invidious = null;
      else {
        const c = checkUrl(put.invidiousUrl, { allow: deps.env.cfg.allowHosts });
        if (!c.ok || c.url.protocol !== "https:") {
          throw new HttpError(
            422,
            "invalid_invidious_url",
            "The Invidious address must be a valid https:// URL.",
          );
        }
        invidious = c.url.origin;
      }
    }
    const resultBackend = put.backend ?? cur.backend;
    const resultUrl = invidious === undefined ? cur.invidiousUrl : invidious;
    if (resultBackend === "invidious" && !resultUrl) {
      throw new HttpError(
        422,
        "invidious_url_required",
        "Set the Invidious address before choosing that backend.",
      );
    }
    immediate(db, (tx) => {
      const set = (key: string, value: string) =>
        tx
          .insert(appSettings)
          .values({ key, value })
          .onConflictDoUpdate({ target: appSettings.key, set: { value } })
          .run();
      if (put.enabled !== undefined && put.enabled !== cur.enabled) {
        set(K.enabled, put.enabled ? "1" : "0");
        if (put.enabled) set(K.tosAck, JSON.stringify({ userId: actorUserId, at: now() }));
        changed.push("enabled");
      }
      if (put.backend !== undefined && put.backend !== cur.backend) {
        set(K.backend, put.backend);
        changed.push("backend");
      }
      if (invidious !== undefined && invidious !== cur.invidiousUrl) {
        if (invidious === null)
          tx.delete(appSettings).where(eq(appSettings.key, K.invidiousUrl)).run();
        else set(K.invidiousUrl, invidious);
        changed.push("invidiousUrl");
      }
    });
    const next = settings();
    return { enabled: next.enabled, backend: next.backend, changed };
  }

  function setCookies(text: string): void {
    validateCookies(text);
    const sealed = secrets.sealCredential(text, integrationAad(COOKIES_ID, "cookies"));
    putSetting(K.cookies, JSON.stringify({ sealed, at: now() }));
  }
  const clearCookies = (): void => delSetting(K.cookies);

  function unblock(): void {
    const id = settings().backend;
    saveState(id, { status: "ok", reason: null, blockedUntil: null, consecutive: 0 });
    // Everything that waited for the block lifts now; the preserve worker picks it up.
    db.update(episodes)
      .set({ preserveNextAt: now() })
      .where(
        and(
          eq(episodes.preserveState, "queued"),
          isNotNull(episodes.preserveNextAt),
          inArray(
            episodes.id,
            db
              .select({ id: youtubeVideos.episodeId })
              .from(youtubeVideos)
              .where(isNotNull(youtubeVideos.episodeId)),
          ),
        ),
      )
      .run();
    db.update(youtubeJobs)
      .set({ nextAt: now() })
      .where(and(eq(youtubeJobs.state, "queued"), eq(youtubeJobs.kind, "audio")))
      .run();
    preserve.kick();
  }

  async function status(): Promise<YoutubeAdminStatus> {
    const s = settings();
    const t = now();
    const st = stateRow(s.backend);
    const state = {
      status: st?.status ?? "ok",
      reason: st?.reason ?? null,
      blockedUntil: st?.status === "blocked" ? (st.blockedUntil ?? null) : null,
      consecutive: st?.consecutive ?? 0,
    };
    const info = await tool.info();
    const count = (stateName: "queued" | "failed" | "leased") =>
      db
        .select({ n: sql<number>`count(*)` })
        .from(youtubeJobs)
        .where(eq(youtubeJobs.state, stateName))
        .get()?.n ?? 0;
    const recent = db
      .select({
        code: youtubeJobs.errorCode,
        n: sql<number>`count(*)`,
        last: sql<number>`max(${youtubeJobs.updatedAt})`,
      })
      .from(youtubeJobs)
      .where(
        and(isNotNull(youtubeJobs.errorCode), sql`${youtubeJobs.updatedAt} > ${t - 7 * 24 * HOUR}`),
      )
      .groupBy(youtubeJobs.errorCode)
      .orderBy(desc(sql`max(${youtubeJobs.updatedAt})`))
      .limit(10)
      .all();
    const sources = db
      .select({
        itemId: youtubeSources.itemId,
        title: items.title,
        kind: youtubeSources.kind,
        listError: youtubeSources.listError,
        videos: sql<number>`(SELECT count(*) FROM youtube_videos v WHERE v.item_id = ${youtubeSources.itemId})`,
      })
      .from(youtubeSources)
      .innerJoin(items, eq(items.id, youtubeSources.itemId))
      .orderBy(items.sortTitle)
      .all();
    const listProblem = sources.find(
      (x) => x.listError && x.listError !== "bot_check" && x.listError !== "rate_limited",
    );
    const problem =
      describeProblem(state, t) ??
      (info.origin === "missing" && s.backend === "ytdlp_local"
        ? "yt-dlp is not installed on this server."
        : listProblem
          ? "A YouTube source could not be listed. See the list below."
          : null);
    return {
      enabled: isEnabled(),
      forceDisabled: cfg.forceDisabled,
      backend: s.backend,
      availableBackends: availableBackends(),
      invidiousUrl: s.invidiousUrl,
      tosAck: s.tosAck,
      backendState: state as YoutubeAdminStatus["backendState"],
      problem,
      ytdlp: { ...info, path: null, autoUpdate: cfg.autoUpdate && !cfg.ytdlpPath },
      cookies: cookiesInfo(),
      workers: workers.list(),
      queue: { queued: count("queued"), leased: count("leased"), failed: count("failed") },
      recentErrors: recent.map((r) => ({ code: r.code as string, count: r.n, lastAt: r.last })),
      sources: sources.map((x) => ({ ...x, kind: x.kind })),
    };
  }

  deps.metrics.setYoutubeStats(() => {
    const id = settings().backend;
    const s = stateRow(id);
    const until = s?.status === "blocked" && s.blockedUntil ? s.blockedUntil : 0;
    const c = (state: "queued" | "leased" | "failed") =>
      db
        .select({ n: sql<number>`count(*)` })
        .from(youtubeJobs)
        .where(eq(youtubeJobs.state, state))
        .get()?.n ?? 0;
    return {
      backend: id,
      up: until > now() ? 0 : 1,
      blockedSeconds: Math.max(0, Math.ceil((until - now()) / 1000)),
      queue: { queued: c("queued"), leased: c("leased"), failed: c("failed") },
      ytdlpVersion: lastKnownVersion,
      workers: workers.stats(),
    };
  });
  let lastKnownVersion: string | null = null;

  /** What the show screen needs; null for a show that is not a YouTube source. */
  function infoFor(itemId: string, manager: boolean): YoutubeSourceInfo | null {
    const r = db.select().from(youtubeSources).where(eq(youtubeSources.itemId, itemId)).get();
    if (!r) return null;
    const skipped =
      db
        .select({ n: sql<number>`count(*)` })
        .from(youtubeVideos)
        .where(and(eq(youtubeVideos.itemId, itemId), sql`${youtubeVideos.status} != 'kept'`))
        .get()?.n ?? 0;
    return {
      kind: r.kind,
      id: r.sourceId,
      handle: r.handle,
      options: {
        audioOnly: r.audioOnly,
        maxMinutes: r.maxMinutes,
        skipShorts: r.skipShorts,
        backfill: r.backfillCount,
      },
      listError: manager ? r.listError : null,
      lastListedAt: r.lastListedAt,
      skippedCount: skipped,
    };
  }

  const isYoutubeShow = (itemId: string): boolean =>
    db
      .select({ id: youtubeSources.itemId })
      .from(youtubeSources)
      .where(eq(youtubeSources.itemId, itemId))
      .get() !== undefined;

  let lastDailyUpdate = now();

  return {
    isEnabled,
    requireEnabled,
    /** `SB_WORKER_ALLOW_IPS`; empty means any client address may reach the worker routes. */
    workerAllowIps: (): string[] => cfg.workerAllowIps ?? [],
    settings,
    putSettings,
    setCookies,
    clearCookies,
    unblock,
    status,
    resolve,
    add,
    patchOptions,
    infoFor,
    isYoutubeShow,
    listSource,
    dueSources,
    applyListing,
    acquirerFor,
    skipSource,
    backend,
    workers,
    tool,
    /** Admin "Update now" (and the daily job). */
    update: async () => {
      requireEnabled(); // off means no request of this spec, an admin click included (hard rule 6)
      return updateYtdlp("manual");
    },
    async rollback() {
      const outcome = await tool.rollback();
      deps.metrics.youtubeYtdlpUpdates.inc({ outcome });
      return outcome;
    },
    /** Make the admin "Refresh segments" effective: the video is due again at once. */
    resetSegmentCheck(episodeId: string): void {
      db.update(youtubeVideos)
        .set({ segmentsCheckedAt: null })
        .where(eq(youtubeVideos.episodeId, episodeId))
        .run();
    },
    /** Scheduled pass: list due sources, and the daily yt-dlp update. Does nothing while off. */
    async runPass(): Promise<void> {
      if (!isEnabled()) return;
      if (settings().backend === "ytdlp_local") {
        await tool.ensure();
        lastKnownVersion = await tool.version().catch(() => null);
      }
      for (const id of dueSources(2)) {
        await listSource(id);
        await ensureCover(id);
      }
      await workers.sweep();
      if (
        cfg.autoUpdate &&
        !cfg.ytdlpPath &&
        settings().backend === "ytdlp_local" &&
        now() - lastDailyUpdate >= 24 * HOUR
      ) {
        lastDailyUpdate = now();
        await updateYtdlp("daily");
      }
    },
    /** For the shipped image: where releases may be fetched from. */
    releaseHosts: { allow: RELEASE_ALLOW_HOSTS, redirectSuffixes: RELEASE_REDIRECT_SUFFIXES },
    /** Test seam: forget the listing cache of resolved sources. */
    clearResolveCache: () => resolveCache.clear(),
  };
}

export type Youtube = ReturnType<typeof createYoutube>;
