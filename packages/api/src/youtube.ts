/**
 * YouTube sources (YOUTUBE-ADSKIP-SPEC Stage 2): the admin settings, the member add flow
 * (resolve, then create) and the admin status view. Cookies and every other secret are write-only:
 * no response here ever carries one.
 */
import { z } from "zod";

export const YOUTUBE_BACKENDS = ["ytdlp_local", "ytdlp_remote", "invidious"] as const;
export const YoutubeBackendId = z.enum(YOUTUBE_BACKENDS);
export type YoutubeBackendId = z.infer<typeof YoutubeBackendId>;

export const YoutubeSourceKind = z.enum(["channel", "playlist"]);
export type YoutubeSourceKind = z.infer<typeof YoutubeSourceKind>;

/** Per-channel and per-playlist options (spec 9.9). */
export const YoutubeSourceOptions = z.object({
  /** Default true. False keeps the video (`keep_video`). */
  audioOnly: z.boolean().default(true),
  /** null or absent: no limit. */
  maxMinutes: z.number().int().min(1).max(1440).nullable().optional(),
  skipShorts: z.boolean().default(true),
  /** How many of the newest videos are kept right away; capped by `SB_YT_BACKFILL_MAX` (50). */
  backfill: z.number().int().min(0).max(500).default(10),
});
export type YoutubeSourceOptions = z.infer<typeof YoutubeSourceOptions>;

export const YoutubeSourceOptionsPatch = z.object({
  audioOnly: z.boolean().optional(),
  maxMinutes: z.number().int().min(1).max(1440).nullable().optional(),
  skipShorts: z.boolean().optional(),
  backfill: z.number().int().min(0).max(500).optional(),
});
export type YoutubeSourceOptionsPatch = z.infer<typeof YoutubeSourceOptionsPatch>;

/** `source` of `POST /api/podcasts`. */
export const YoutubeSourceInput = z.object({
  type: z.literal("youtube"),
  kind: YoutubeSourceKind,
  /** `UC...` for a channel, `PL...` (or `UU`, `OLAK5uy_`) for a playlist. From `POST /api/youtube/resolve`. */
  id: z.string().min(2).max(64),
  options: YoutubeSourceOptions.optional(),
});
export type YoutubeSourceInput = z.infer<typeof YoutubeSourceInput>;

/** What the show screen needs about a YouTube show; null on every other show. */
export const YoutubeSourceInfo = z.object({
  kind: YoutubeSourceKind,
  id: z.string(),
  handle: z.string().nullable(),
  options: z.object({
    audioOnly: z.boolean(),
    maxMinutes: z.number().nullable(),
    skipShorts: z.boolean(),
    backfill: z.number(),
  }),
  /** Manager only; a short stable code such as `bot_check` or `list_failed`. */
  listError: z.string().nullable(),
  lastListedAt: z.number().nullable(),
  /** Videos seen but not turned into episodes (Shorts, too long, live, unavailable). */
  skippedCount: z.number(),
});
export type YoutubeSourceInfo = z.infer<typeof YoutubeSourceInfo>;

/** `GET /api/youtube/config` (any member). */
export const YoutubeConfigResponse = z.object({ enabled: z.boolean() });
export type YoutubeConfigResponse = z.infer<typeof YoutubeConfigResponse>;

export const YoutubeResolveRequest = z.object({ input: z.string().trim().min(1).max(2048) });
export type YoutubeResolveRequest = z.infer<typeof YoutubeResolveRequest>;

export const YoutubeResolveResponse = z.object({
  kind: YoutubeSourceKind,
  id: z.string(),
  displayName: z.string(),
  /** Always null for now (no cover is fetched for a YouTube source). */
  cover: z.string().nullable(),
  handle: z.string().nullable(),
  /** A show for this source already exists in the requested library. */
  alreadyAdded: z.boolean(),
  /** The existing show's id (in the first library that has it) when `alreadyAdded`. */
  podcastId: z.string().optional(),
});
export type YoutubeResolveResponse = z.infer<typeof YoutubeResolveResponse>;

export const YOUTUBE_TOS_TEXT =
  "Downloading from YouTube is against YouTube's terms of service. This feature is meant for private installs. You are responsible for how you use it.";

/** `PUT /api/admin/youtube/settings`; every field is optional, enabling needs `tosAck: true`. */
export const YoutubeSettingsPut = z.object({
  enabled: z.boolean().optional(),
  tosAck: z.boolean().optional(),
  backend: YoutubeBackendId.optional(),
  /** `https://host[:port]`; required before `invidious` works. null clears it. */
  invidiousUrl: z.string().trim().max(2048).nullable().optional(),
});
export type YoutubeSettingsPut = z.infer<typeof YoutubeSettingsPut>;

export const YoutubeBackendState = z.object({
  status: z.enum(["ok", "blocked", "degraded"]),
  reason: z.string().nullable(),
  blockedUntil: z.number().nullable(),
  consecutive: z.number(),
});

/** One remote fetch worker as the admin sees it. No token material, no video ids or titles. */
export const YoutubeWorkerInfo = z.object({
  id: z.string(),
  label: z.string(),
  /** Seen within the last 90 seconds (a worker polls at least every 30). */
  online: z.boolean(),
  createdAt: z.number(),
  lastSeenAt: z.number().nullable(),
  lastSeenAgoSec: z.number().nullable(),
  version: z.string().nullable(),
  ytdlpVersion: z.string().nullable(),
  revokedAt: z.number().nullable(),
  /** What it holds right now: the kind of job, its state and since when; null when idle. */
  currentJob: z
    .object({
      kind: z.enum(["audio", "list"]),
      state: z.enum(["leased", "uploading"]),
      since: z.number().nullable(),
    })
    .nullable(),
});
export type YoutubeWorkerInfo = z.infer<typeof YoutubeWorkerInfo>;

export const YoutubeWorkerCreate = z.object({ label: z.string().trim().min(1).max(60) });
export type YoutubeWorkerCreate = z.infer<typeof YoutubeWorkerCreate>;
export const YoutubeWorkerRename = YoutubeWorkerCreate;
export type YoutubeWorkerRename = z.infer<typeof YoutubeWorkerRename>;

/** `POST /api/admin/youtube/workers` and `.../:id/rotate`: the only time the token is ever shown. */
export const YoutubeWorkerCreated = z.object({
  worker: YoutubeWorkerInfo,
  token: z.string(),
});
export type YoutubeWorkerCreated = z.infer<typeof YoutubeWorkerCreated>;

export const YoutubeWorkersResponse = z.object({ workers: z.array(YoutubeWorkerInfo) });
export type YoutubeWorkersResponse = z.infer<typeof YoutubeWorkersResponse>;

export const YoutubeAdminStatus = z.object({
  enabled: z.boolean(),
  /** `SB_YOUTUBE_DISABLE=true`: the setting is ignored. */
  forceDisabled: z.boolean(),
  backend: YoutubeBackendId,
  /** Backends that can run on this server now; the others answer "not available yet". */
  availableBackends: z.array(YoutubeBackendId),
  invidiousUrl: z.string().nullable(),
  tosAck: z.object({ userId: z.string(), at: z.number() }).nullable(),
  backendState: YoutubeBackendState,
  /** A plain-language line the admin view shows when the backend is blocked or failing; else null. */
  problem: z.string().nullable(),
  ytdlp: z.object({
    version: z.string().nullable(),
    path: z.string().nullable(),
    /** `data` (updatable copy), `baked` (image fallback), `operator` (SB_YT_DLP_PATH). */
    origin: z.enum(["data", "baked", "operator", "missing"]),
    autoUpdate: z.boolean(),
    lastUpdateAt: z.number().nullable(),
    lastUpdateOk: z.boolean().nullable(),
    canRollback: z.boolean(),
  }),
  cookies: z.object({
    /** `env` (mounted file, read-only), `stored` (sealed in the database) or `none`. */
    source: z.enum(["env", "stored", "none"]),
    setAt: z.number().nullable(),
  }),
  /** Remote fetch workers (never carries a token or its hash). */
  workers: z.array(YoutubeWorkerInfo),
  queue: z.object({ queued: z.number(), leased: z.number(), failed: z.number() }),
  /** No titles, URLs or video ids. */
  recentErrors: z.array(z.object({ code: z.string(), count: z.number(), lastAt: z.number() })),
  sources: z.array(
    z.object({
      itemId: z.string(),
      title: z.string(),
      kind: YoutubeSourceKind,
      listError: z.string().nullable(),
      videos: z.number(),
    }),
  ),
});
export type YoutubeAdminStatus = z.infer<typeof YoutubeAdminStatus>;

/** `PUT /api/admin/youtube/cookies`: a Netscape `cookies.txt`, up to 256 KiB. Never returned. */
export const YoutubeCookiesPut = z.object({
  cookies: z
    .string()
    .min(1)
    .max(256 * 1024),
});
export type YoutubeCookiesPut = z.infer<typeof YoutubeCookiesPut>;

export const YoutubeOkResponse = z.object({ ok: z.literal(true) });
export type YoutubeOkResponse = z.infer<typeof YoutubeOkResponse>;
