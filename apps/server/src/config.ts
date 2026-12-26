import { statfsSync } from "node:fs";
import { isIP } from "node:net";
import { join, relative } from "node:path";
import { Cron } from "croner";
import { z } from "zod";
import { type PasskeyRp, resolvePasskeyRp } from "./auth/passkey-rp.js";
import {
  type GoogleEndpoints,
  type GoogleOverrides,
  googleEndpointsFrom,
  PRODUCTION_ENDPOINTS,
} from "./google/endpoints.js";
import { type AllowList, parseAllowList } from "./podcasts/ssrf.js";

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

export interface S3Settings {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  readOnly: boolean;
}

export type BackupTarget =
  | {
      kind: "s3";
      bucket: string;
      prefix: string;
      /** Same bucket name on the same endpoint as the media bucket (prefix overlap rules apply). */
      sameBucketAsMedia: boolean;
    }
  | { kind: "local"; dir: string };

export type RequireTotp = "none" | "admins" | "all";

export interface Config {
  dataDir: string;
  dbPath: string;
  tmpDir: string;
  host: string;
  port: number;
  publicUrl?: string;
  logLevel: string;
  logPretty: boolean;
  trustedProxies: string[];
  /** Lower-case header holding the real client IP; only honoured from trusted proxies. */
  clientIpHeader?: string;
  metricsToken?: string;
  /** Key material for encryption at rest and HMACs (HKDF-derived). Never log. */
  secretKey: string;
  auth: {
    requireTotp: RequireTotp;
    sessionIdleDays: number;
    sessionMaxDays: number;
    inviteDefaultHours: number;
    cookieSecure: boolean;
    auditRetentionDays: number;
  };
  s3: S3Settings;
  backup: {
    target: BackupTarget;
    /**
     * Own S3 connection for backups (set when `SB_BACKUP_S3_ACCESS_KEY_ID` is). Absent: backups reuse
     * the media connection. Never subject to `SB_S3_READ_ONLY`. Secrets: redacted in the config dump.
     */
    s3?: S3Settings;
    cron: string;
    verifyCron: string;
    keepRecent: number;
    keepWeekly: number;
    keepMonthly: number;
    maxAgeHours: number;
    autoRestore: boolean;
  };
  /** Local cover cache (`SB_ART_DIR`, default `<dataDir>/art`). */
  artDir: string;
  scan: {
    cron: string;
    onStart: boolean;
    probeConcurrency: number;
    probeTimeoutSeconds: number;
    missingGraceHours: number;
    /** A scan run that marks more than this percent (and `purgeHoldMinFiles`) of a library missing holds the purge. */
    purgeHoldPercent: number;
    purgeHoldMinFiles: number;
    ffprobePath: string;
    ffmpegPath: string;
  };
  stream: { urlTtlSeconds: number };
  downloads: { maxPerUser: number; maxBgPerUser: number };
  audnexus: { enabled: boolean; url: string; region: string };
  /** Phase 3: optional MusicBrainz and Cover Art Archive enrichment (off by default). */
  musicbrainz: {
    enabled: boolean;
    contact?: string;
    url: string;
    coverartUrl: string;
    cron: string;
    batch: number;
  };
  /** Phase 3: seconds of listening that count as a play. */
  plays: { minSeconds: number };
  playlists: { maxPerUser: number; maxTracks: number };
  likes: { max: number };
  /** Snippet sharing (SHARES-SPEC): clip lengths in seconds, link lifetime, per-member cap, clip cache. */
  shares: {
    enabled: boolean;
    maxMusicSeconds: number;
    maxSpokenSeconds: number;
    ttlDays: number;
    maxActivePerUser: number;
    /** `SB_SHARE_PLAYLIST_MAX_TRACKS`: songs in a shared playlist; 0 turns playlist sharing off. */
    maxPlaylistTracks: number;
    /** `SB_SHARE_CACHE_MAX_MB`: budget of the clip folder; least recently served clips go first. */
    cacheMaxMb: number;
    /** `SB_SHARE_CACHE_IDLE_DAYS`: a clip not played for this many days is deleted; 0 turns this off. */
    cacheIdleDays: number;
    /** `SB_SHARES_DIR`, default `<dataDir>/shares`. */
    dir: string;
  };
  /** Phase 4: podcasts (feeds, discovery, preserve, extraction). */
  podcasts: {
    enabled: boolean;
    pollCron: string;
    pollMinutes: number;
    pollBatch: number;
    pollConcurrency: number;
    maxFeedMb: number;
    maxEpisodesPerFeed: number;
    /** `SB_PODCAST_MAX_FEED_ELEMENTS`: a feed with more XML elements than this fails to refresh. */
    maxFeedElements: number;
    maxEpisodeMb: number;
    preserveConcurrency: number;
    retentionGraceHours: number;
    backfillMax: number;
    proxyAll: boolean;
    proxyMaxPerUser: number;
    /** Parsed `SB_PODCAST_ALLOW_HOSTS`; env only, never settable through the API. */
    allowHosts: AllowList;
    searchEnabled: boolean;
    searchUrl: string;
    searchCountry: string;
    cacheMb: number;
    extractTimeoutSeconds: number;
  };
  /** YouTube and ad-skip spec, Stage 1: skip segments and the SponsorBlock lookup. */
  skip: SkipSettings;
  /** YouTube and ad-skip spec, Stage 2: YouTube sources (the admin setting, not this, turns them on). */
  youtube: YoutubeSettings;
  /** Phase 5: uploads, quotas and user libraries. */
  uploads: UploadSettings;
  /** Phase 6: Google Drive libraries. */
  drive: DriveSettings;
  /** Phase 7: Lidarr album requests and pickup (off unless `url` is set). */
  lidarr: LidarrSettings;
  /** Phase 9: MCP endpoint and its OAuth authorization server (off by default). */
  mcp: McpSettings;
  /** Built PWA directory; undefined means API-only. */
  webDir?: string;
  /** Dev only: no-store web files, per-request file lookup, and clients drop their caches. */
  devNoCache: boolean;
  /** `SB_ALLOW_SCHEMA_DOWNGRADE`: start even when the database was migrated by a newer build. */
  allowSchemaDowngrade: boolean;
  /** `SB_SHUTDOWN_DEADLINE_MS`: total time shutdown may take; keep it below the stop grace period. */
  shutdownDeadlineMs: number;
  /**
   * `SB_ANDROID_CERT_SHA256`: signing-certificate fingerprints of the Android app (upper-case,
   * colon-separated) for `/.well-known/assetlinks.json`. Empty: the file is not served.
   */
  androidCertSha256: string[];
  /**
   * `SB_PASSKEYS` (`auto` | `off`) resolved against `SB_PUBLIC_URL` and the Android fingerprints:
   * where passkeys work, or why they are off.
   */
  passkeys: PasskeyRp;
  warnings: string[];
}

export interface SkipSettings {
  /** `SB_SPONSORBLOCK_ENABLED`: look segments up for YouTube-sourced episodes. */
  sponsorblockEnabled: boolean;
  /** `SB_SPONSORBLOCK_URL`, https only, no trailing slash. A private mirror needs `SB_PODCAST_ALLOW_HOSTS`. */
  sponsorblockUrl: string;
  /** Length of the hash prefix sent to SponsorBlock (4..8). */
  sponsorblockPrefixLen: number;
  /** Global requests per second to SponsorBlock. */
  sponsorblockRps: number;
  /** Segments with fewer votes than this are dropped. */
  sponsorblockMinVotes: number;
  /** Distinct members reporting one segment that suppress it for everyone. */
  reportThreshold: number;
  /** An AI segment below this confidence resolves `auto` to `button`. */
  aiAutoSkipMinConfidence: number;
}

export interface YoutubeSettings {
  /** `SB_YOUTUBE_DISABLE=true`: force-off regardless of the admin setting. */
  forceDisabled: boolean;
  /** `SB_YT_DLP_PATH`: an operator-managed binary (never auto-updated). Unset: the data-volume copy. */
  ytdlpPath?: string;
  /** `SB_YT_DLP_BAKED_PATH`: the pinned fallback shipped in the image. */
  bakedPath: string;
  /** `SB_YT_AUTO_UPDATE`: daily self-update of yt-dlp; off by default (the image-pinned binary is used). */
  autoUpdate: boolean;
  /** `SB_WORKER_ALLOW_IPS`: IPs/CIDRs allowed to call `/api/worker/*`; empty or absent = any. */
  workerAllowIps?: string[];
  /** `SB_YT_DLP_CHANNEL`: stable or nightly. */
  channel: "stable" | "nightly";
  /** `SB_YT_COOKIES_FILE`: a mounted cookies file; wins over a stored one. */
  cookiesFile?: string;
  maxSources: number;
  backfillMax: number;
  pollMinMinutes: number;
  /** Videos asked for from a listing (first listing / later polls). */
  listLimit: number;
  concurrency: number;
  minIntervalSeconds: number;
  maxDownloadsPerHour: number;
  limitRateKbps: number;
  jobTimeoutMinutes: number;
  maxMb: number;
  botRetryMax: number;
  breakThreshold: number;
  /** `SB_YT_JS_RUNTIME`: the JavaScript runtime handed to yt-dlp (`node` or `node:/path`). */
  jsRuntime: string;
  /** `SB_YT_WORKER_RPM`: requests per minute per worker token. */
  workerRpm: number;
  /** `SB_YT_LEASE_SECONDS`: a job lease; every heartbeat or chunk extends it. */
  leaseSeconds: number;
  /** `SB_YT_UPLOAD_CHUNK_MB` in bytes: the largest chunk the server accepts (under Cloudflare's 100 MB). */
  uploadChunkBytes: number;
  /** `SB_YT_WORKER_STALE_MIN`: no worker seen for this long with jobs queued is a problem. */
  workerStaleMinutes: number;
  /** `SB_YT_WORKER_CLAIM_WAIT_SECONDS`: how long a claim long-polls. */
  claimWaitSeconds: number;
}

export type McpAdminMode = "on" | "read" | "off";

export interface McpSettings {
  /** `SB_MCP=on`: the OAuth endpoints and `/mcp` exist. Off: every one of them is 404. */
  enabled: boolean;
  /**
   * `SB_MCP_ADMIN`: `on` (default) offers admin:read and admin:write; `read` offers only
   * admin:read (admin:write and its tools are hidden server-wide); `off` hides both.
   */
  admin: McpAdminMode;
}

export type DriveMode = "byo" | "service_account" | "server";
export const DRIVE_MODES: readonly DriveMode[] = ["byo", "service_account", "server"];
export type DriveAppScope = "file" | "readonly" | "full";

export interface DriveSettings {
  enabled: boolean;
  modes: DriveMode[];
  /** Mode C OAuth client. Both or neither; the secret is redacted in the config dump. */
  clientId?: string;
  clientSecret?: string;
  appScope: DriveAppScope;
  broadScopeAck: boolean;
  maxLibrariesPerUser: number;
  readOnly: boolean;
  /** Owners may grant `can_upload` on a Drive library (it spends the owner's Drive storage and quota). */
  allowSharedUploads: boolean;
  rpsPerCredential: number;
  maxStreamsPerLibrary: number;
  maxStreamsPerUser: number;
  maxStreamsGlobal: number;
  cacheBytes: number;
  pollSeconds: number;
  fullScanCron: string;
  maxFiles: number;
  pickerApiKey?: string;
  pickerAppId?: string;
  /** `<SB_PUBLIC_URL>/api/drive/oauth/callback`, shown to users and used as the OAuth redirect. */
  redirectUri?: string;
  /**
   * Google endpoints: `PRODUCTION_ENDPOINTS` unless the test-only `SB_GOOGLE_*_URL` settings override
   * them (the local test bed's fake Google).
   */
  googleEndpoints?: GoogleEndpoints;
}

export interface LidarrSettings {
  enabled: boolean;
  /** Origin plus an optional URL base, no trailing slash. */
  url?: string;
  /** Secret: redacted in the config dump. */
  apiKey?: string;
  libraryId?: string;
  rootFolder?: string;
  /** Where Lidarr's root folder sits inside the library, "" or "Sub/Dir/". */
  librarySubfolder?: string;
  qualityProfile?: string;
  metadataProfile?: string;
  /** Secret: redacted in the config dump. Unset: the webhook answers 404. */
  webhookPassword?: string;
  timeoutMs: number;
  pollSeconds: number;
  requestsPerDay: number;
  maxOpen: number;
  staleDays: number;
  /** Minutes after an import webhook to scan the album's folder again (ascending); empty: none. */
  rescanMinutes: number[];
}

export interface UploadSettings {
  enabled: boolean;
  chunkBytes: number;
  maxFileBytes: number;
  maxCoverBytes: number;
  maxFiles: number;
  maxSessionsPerUser: number;
  maxParallelPerUser: number;
  maxParallelGlobal: number;
  sessionTtlHours: number;
  /** Staging prefix in every library bucket; always ends with `/`. */
  stagingPrefix: string;
  janitorCron: string;
  historyDays: number;
  /** Bucket for user-created libraries (defaults to the media bucket). */
  userLibraryBucket: string;
  /** Root prefix for user libraries (`users/`); undefined = users cannot create libraries. */
  userLibraryPrefix?: string;
  /**
   * Own S3 connection for uploads into the user-library bucket (set when
   * `SB_UPLOADS_S3_ACCESS_KEY_ID` is). Lets the media bucket stay read-only while members upload to
   * another bucket with a separate key. `bucket` is `userLibraryBucket`, `readOnly` is false. Secrets:
   * redacted in the config dump.
   */
  s3?: S3Settings;
}

const MIB = 1024 * 1024;

/** The same normalisation library prefixes get: no leading `/`, no `.`/`..`, trailing `/`. */
function normalizeUploadPrefix(raw: string, name: string, issues: string[]): string | undefined {
  const p = raw.replace(/^\/+/, "");
  const segs = p.split("/").filter((s) => s !== "");
  if (segs.length === 0 || segs.some((s) => s === "." || s === "..")) {
    issues.push(`${name}: must be a folder path without "." or ".." segments`);
    return undefined;
  }
  const out = `${segs.join("/")}/`;
  if (out.startsWith("_system/")) {
    issues.push(`${name}: must not start with _system/ (reserved)`);
    return undefined;
  }
  return out;
}

const overlaps = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

const bool = (def: boolean) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .transform((v, ctx) => {
      if (["true", "1", "yes"].includes(v)) return true;
      if (["false", "0", "no"].includes(v)) return false;
      ctx.addIssue({ code: "custom", message: "must be true/false/1/0/yes/no" });
      return z.NEVER;
    })
    .optional()
    .transform((v) => v ?? def);

const requiredStr = z.string().trim().min(1, "is required");
const optionalStr = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v ? v : undefined));
const url = z.string().trim().pipe(z.url("must be a valid URL"));
const int = (def: number, min: number, max = Number.MAX_SAFE_INTEGER) =>
  z
    .string()
    .trim()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === "") return def;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) {
        ctx.addIssue({ code: "custom", message: `must be an integer between ${min} and ${max}` });
        return z.NEVER;
      }
      return n;
    });
const withDefault = (def: string) =>
  z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v : def));

const cron = (def: string) =>
  withDefault(def).refine(
    (v) => {
      try {
        new Cron(v, { paused: true }).stop();
        return true;
      } catch {
        return false;
      }
    },
    { message: "must be a valid cron expression" },
  );

// proxy-addr (Fastify trustProxy) accepts IPs, CIDRs and these names; anything else would only
// fail later, at server start, with a less helpful message and the wrong exit code.
const PROXY_NAMES = new Set(["loopback", "linklocal", "uniquelocal"]);
function validProxy(entry: string): boolean {
  if (PROXY_NAMES.has(entry)) return true;
  const [addr = "", bits, ...rest] = entry.split("/");
  const family = isIP(addr);
  if (!family || rest.length > 0) return false;
  if (bits === undefined) return true;
  const n = Number(bits);
  return /^\d+$/.test(bits) && n <= (family === 4 ? 32 : 128);
}

export interface VirtualHostBucket {
  bucket: string;
  endpoint: string;
  region?: string;
}

const REGION_LABEL = /^[a-z]{2,3}(?:-[a-z0-9]+)*-\d+$/;
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

/**
 * Splits a virtual-hosted bucket address such as `media.us-east-1.objects.example.com` (optionally
 * with `https://` and a trailing slash) into bucket (first label), endpoint (`https://` plus every
 * label after the first) and region (the first region-shaped label after the bucket, else the
 * second label unless it is `s3`). Returns undefined when the value is not a host with at least
 * three labels, so a plain bucket name, or a dotted name that is not a host, is left alone.
 */
export function parseVirtualHostBucket(raw: string): VirtualHostBucket | undefined {
  const host = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  if (!host || /[/\s@?#]/.test(host)) return undefined;
  const labels = host.split(".");
  if (labels.length < 3 || !labels.every((l) => HOST_LABEL.test(l))) return undefined;
  const rest = labels.slice(1);
  const region =
    rest.slice(0, -1).find((l) => REGION_LABEL.test(l)) ??
    (rest[0] !== "s3" && rest.length > 1 ? rest[0] : undefined);
  return { bucket: labels[0] as string, endpoint: `https://${rest.join(".")}`, region };
}

const envSchema = z.object({
  SB_DATA_DIR: withDefault("/data"),
  SB_HOST: withDefault("0.0.0.0"),
  SB_PORT: int(8080, 1, 65535),
  SB_PUBLIC_URL: z
    .string({
      error:
        "is required: set it to the public address users open, for example https://sb.example.com " +
        "(it builds invite and reset links and drives the CSRF origin check)",
    })
    .trim()
    .min(
      1,
      "is required: set it to the public address users open, for example https://sb.example.com",
    )
    .pipe(z.url("must be a valid URL")),
  SB_LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .optional()
    .transform((v) => v ?? "info"),
  SB_LOG_PRETTY: bool(false),
  SB_TRUSTED_PROXIES: optionalStr.refine(
    (v) =>
      (v ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean)
        .every(validProxy),
    { message: "must be comma-separated IP addresses/CIDRs (or loopback/linklocal/uniquelocal)" },
  ),
  SB_CLIENT_IP_HEADER: optionalStr
    .refine((v) => v === undefined || /^[A-Za-z0-9-]+$/.test(v), {
      message: "must be an HTTP header name such as cf-connecting-ip",
    })
    .transform((v) => v?.toLowerCase()),
  SB_METRICS_TOKEN: optionalStr,
  SB_SECRET_KEY: z.string().min(32, "is required and must be at least 32 characters"),
  SB_REQUIRE_TOTP: z
    .enum(["none", "admins", "all"])
    .optional()
    .transform((v) => v ?? "admins"),
  SB_SESSION_IDLE_DAYS: int(30, 1, 3650),
  SB_SESSION_MAX_DAYS: int(90, 1, 3650),
  SB_INVITE_DEFAULT_HOURS: int(72, 1, 24 * 365),
  SB_COOKIE_SECURE: optionalStr.transform((v, ctx) => {
    if (v === undefined) return undefined;
    const l = v.toLowerCase();
    if (["true", "1", "yes"].includes(l)) return true;
    if (["false", "0", "no"].includes(l)) return false;
    ctx.addIssue({ code: "custom", message: "must be true/false/1/0/yes/no" });
    return z.NEVER;
  }),
  SB_AUDIT_RETENTION_DAYS: int(180, 1, 36500),
  SB_S3_ENDPOINT: url,
  SB_S3_REGION: withDefault("us-east-1"),
  SB_S3_BUCKET: requiredStr,
  SB_S3_ACCESS_KEY_ID: requiredStr,
  SB_S3_SECRET_ACCESS_KEY: requiredStr,
  SB_S3_FORCE_PATH_STYLE: bool(false),
  SB_S3_READ_ONLY: bool(false),
  SB_BACKUP_TARGET: z
    .enum(["s3", "local"])
    .optional()
    .transform((v) => v ?? "s3"),
  SB_BACKUP_S3_BUCKET: optionalStr,
  SB_BACKUP_S3_PREFIX: withDefault("_system/backups/"),
  SB_BACKUP_S3_ENDPOINT: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v : undefined))
    .pipe(z.url("must be a valid URL").optional()),
  SB_BACKUP_S3_REGION: optionalStr,
  SB_BACKUP_S3_ACCESS_KEY_ID: optionalStr,
  SB_BACKUP_S3_SECRET_ACCESS_KEY: optionalStr,
  SB_BACKUP_S3_FORCE_PATH_STYLE: z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === "") return undefined;
      if (["true", "1", "yes"].includes(v)) return true;
      if (["false", "0", "no"].includes(v)) return false;
      ctx.addIssue({ code: "custom", message: "must be true/false/1/0/yes/no" });
      return z.NEVER;
    }),
  SB_UPLOADS_S3_ENDPOINT: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v : undefined))
    .pipe(z.url("must be a valid URL").optional()),
  SB_UPLOADS_S3_REGION: optionalStr,
  SB_UPLOADS_S3_ACCESS_KEY_ID: optionalStr,
  SB_UPLOADS_S3_SECRET_ACCESS_KEY: optionalStr,
  SB_UPLOADS_S3_FORCE_PATH_STYLE: z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === "") return undefined;
      if (["true", "1", "yes"].includes(v)) return true;
      if (["false", "0", "no"].includes(v)) return false;
      ctx.addIssue({ code: "custom", message: "must be true/false/1/0/yes/no" });
      return z.NEVER;
    }),
  SB_BACKUP_LOCAL_DIR: optionalStr,
  SB_BACKUP_CRON: cron("0 3,15 * * *"),
  SB_BACKUP_VERIFY_CRON: cron("30 4 * * 0"),
  SB_BACKUP_KEEP_RECENT: int(14, 1),
  SB_BACKUP_KEEP_WEEKLY: int(8, 0),
  SB_BACKUP_KEEP_MONTHLY: int(6, 0),
  SB_BACKUP_MAX_AGE_HOURS: int(24, 0),
  SB_AUTO_RESTORE: bool(false),
  SB_SCAN_CRON: cron("0 */6 * * *"),
  SB_SCAN_ON_START: bool(true),
  SB_SCAN_PROBE_CONCURRENCY: int(3, 1, 8),
  SB_PROBE_TIMEOUT_SECONDS: int(60, 1, 3600),
  SB_SCAN_MISSING_GRACE_HOURS: int(72, 0, 24 * 365),
  SB_SCAN_PURGE_HOLD_PERCENT: int(20, 1, 100),
  SB_SCAN_PURGE_HOLD_MIN_FILES: int(50, 0, 10_000_000),
  SB_STREAM_URL_TTL_SECONDS: int(1800, 60, 604800),
  SB_DOWNLOAD_MAX_PER_USER: int(2, 1, 8),
  SB_DOWNLOAD_MAX_BG_PER_USER: int(6, 1, 16),
  SB_ART_DIR: optionalStr,
  SB_FFPROBE_PATH: withDefault("ffprobe"),
  SB_FFMPEG_PATH: withDefault("ffmpeg"),
  SB_AUDNEXUS_ENABLED: bool(false),
  SB_AUDNEXUS_URL: withDefault("https://api.audnex.us").pipe(z.url("must be a valid URL")),
  SB_AUDNEXUS_REGION: withDefault("us"),
  SB_MUSICBRAINZ_ENABLED: bool(false),
  SB_MUSICBRAINZ_CONTACT: optionalStr,
  SB_MUSICBRAINZ_URL: withDefault("https://musicbrainz.org/ws/2").pipe(
    z.url("must be a valid URL"),
  ),
  SB_COVERART_URL: withDefault("https://coverartarchive.org").pipe(z.url("must be a valid URL")),
  SB_MUSICBRAINZ_CRON: cron("*/10 * * * *"),
  SB_MUSICBRAINZ_BATCH: int(15, 1, 100),
  SB_PLAY_MIN_SECONDS: int(30, 5, 120),
  SB_PLAYLIST_MAX_PER_USER: int(200, 1, 10_000),
  SB_PLAYLIST_MAX_TRACKS: int(5000, 1, 100_000),
  SB_LIKES_MAX: int(10_000, 100, 100_000),
  SB_SHARES_ENABLED: bool(true),
  SB_SHARE_MAX_MUSIC_SECONDS: int(60, 5, 600),
  SB_SHARE_MAX_SPOKEN_SECONDS: int(300, 5, 7200),
  SB_SHARE_TTL_DAYS: int(30, 1, 365),
  SB_SHARE_MAX_ACTIVE_PER_USER: int(100, 1, 10_000),
  SB_SHARE_PLAYLIST_MAX_TRACKS: int(200, 0, 1000),
  SB_SHARE_CACHE_MAX_MB: int(4096, 256, 1_048_576),
  SB_SHARE_CACHE_IDLE_DAYS: int(7, 0, 365),
  SB_SHARES_DIR: optionalStr,
  SB_PODCASTS_ENABLED: bool(true),
  SB_PODCAST_POLL_CRON: cron("*/10 * * * *"),
  SB_PODCAST_POLL_MINUTES: int(60, 15, 1440),
  SB_PODCAST_POLL_BATCH: int(20, 1, 200),
  SB_PODCAST_POLL_CONCURRENCY: int(2, 1, 4),
  SB_PODCAST_MAX_FEED_MB: int(5, 1, 20),
  SB_PODCAST_MAX_EPISODES_PER_FEED: int(5000, 50, 20_000),
  SB_PODCAST_MAX_FEED_ELEMENTS: int(400_000, 1000, 2_000_000),
  SB_PODCAST_MAX_EPISODE_MB: int(1024, 16, 8192),
  SB_PODCAST_PRESERVE_CONCURRENCY: int(1, 1, 3),
  SB_PODCAST_RETENTION_GRACE_HOURS: int(24, 0, 720),
  SB_PODCAST_BACKFILL_MAX: int(200, 0, 100_000),
  SB_PODCAST_PROXY_ALL: bool(false),
  SB_PODCAST_PROXY_MAX_PER_USER: int(2, 1, 16),
  SB_PODCAST_ALLOW_HOSTS: optionalStr,
  SB_PODCAST_SEARCH_ENABLED: bool(true),
  SB_PODCAST_SEARCH_URL: withDefault("https://itunes.apple.com/search").pipe(
    z.url("must be a valid URL"),
  ),
  SB_PODCAST_SEARCH_COUNTRY: withDefault("US").refine((v) => /^[A-Za-z]{2}$/.test(v), {
    message: "must be a two-letter country code",
  }),
  SB_PODCAST_CACHE_MB: int(2048, 64, 102_400),
  SB_PODCAST_EXTRACT_TIMEOUT_SECONDS: int(600, 30, 7200),
  SB_SPONSORBLOCK_ENABLED: bool(true),
  SB_SPONSORBLOCK_URL: withDefault("https://sponsor.ajay.app").pipe(
    z
      .url("must be a valid URL")
      .refine((v) => v.startsWith("https://"), { message: "must be an https:// URL" }),
  ),
  SB_SPONSORBLOCK_PREFIX_LEN: int(4, 4, 8),
  SB_SPONSORBLOCK_RPS: int(1, 1, 20),
  SB_SPONSORBLOCK_MIN_VOTES: int(0, 0, 100),
  SB_SKIP_REPORT_THRESHOLD: int(3, 1, 100),
  SB_YOUTUBE_DISABLE: bool(false),
  SB_YT_DLP_PATH: optionalStr,
  SB_YT_DLP_BAKED_PATH: withDefault("/opt/yt-dlp/yt-dlp"),
  SB_YT_AUTO_UPDATE: bool(false),
  SB_WORKER_ALLOW_IPS: optionalStr,
  SB_YT_DLP_CHANNEL: withDefault("stable").pipe(z.enum(["stable", "nightly"])),
  SB_YT_COOKIES_FILE: optionalStr,
  SB_YT_MAX_SOURCES: int(25, 1, 1000),
  SB_YT_BACKFILL_MAX: int(50, 0, 500),
  SB_YT_POLL_MIN_MINUTES: int(30, 1, 1440),
  SB_YT_LIST_LIMIT: int(30, 5, 200),
  SB_YT_CONCURRENCY: int(1, 1, 2),
  SB_YT_MIN_INTERVAL_SECONDS: int(30, 0, 3600),
  SB_YT_MAX_DOWNLOADS_PER_HOUR: int(12, 1, 1000),
  SB_YT_LIMIT_RATE_KBPS: int(0, 0, 1_000_000),
  SB_YT_JOB_TIMEOUT_MIN: int(120, 1, 1440),
  SB_YT_MAX_MB: int(1024, 16, 8192),
  SB_YT_BOT_RETRY_MAX: int(20, 1, 1000),
  SB_YT_BREAK_THRESHOLD: int(3, 1, 100),
  SB_YT_JS_RUNTIME: withDefault("node"),
  SB_YT_WORKER_RPM: int(120, 10, 6000),
  SB_YT_LEASE_SECONDS: int(600, 30, 3600),
  SB_YT_UPLOAD_CHUNK_MB: int(8, 1, 95),
  SB_YT_WORKER_STALE_MIN: int(10, 1, 1440),
  SB_YT_WORKER_CLAIM_WAIT_SECONDS: int(25, 0, 25),
  SB_AI_AUTO_SKIP_MIN_CONFIDENCE: z
    .string()
    .trim()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === "") return 0.85;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        ctx.addIssue({ code: "custom", message: "must be a number between 0 and 1" });
        return z.NEVER;
      }
      return n;
    }),
  SB_UPLOADS_ENABLED: bool(true),
  SB_UPLOAD_CHUNK_BYTES: int(50 * MIB, 5 * MIB, 95 * MIB),
  SB_UPLOAD_MAX_FILE_BYTES: int(4 * 1024 * MIB, 1 * MIB, 5 * 1024 * MIB),
  SB_UPLOAD_MAX_COVER_BYTES: int(10 * MIB, 64 * 1024, 50 * MIB),
  SB_UPLOAD_MAX_FILES: int(500, 1, 2000),
  SB_UPLOAD_MAX_SESSIONS_PER_USER: int(5, 1, 50),
  SB_UPLOAD_MAX_PARALLEL_PER_USER: int(3, 1, 8),
  SB_UPLOAD_MAX_PARALLEL_GLOBAL: int(8, 1, 64),
  SB_UPLOAD_SESSION_TTL_HOURS: int(48, 1, 168),
  SB_UPLOAD_STAGING_PREFIX: withDefault("incoming/"),
  SB_UPLOAD_JANITOR_CRON: cron("*/15 * * * *"),
  SB_UPLOAD_HISTORY_DAYS: int(30, 1, 3650),
  SB_USER_LIBRARY_BUCKET: optionalStr,
  SB_USER_LIBRARY_PREFIX: optionalStr,
  SB_DRIVE_ENABLED: bool(false),
  SB_DRIVE_MODES: withDefault("byo,service_account"),
  SB_DRIVE_CLIENT_ID: optionalStr,
  SB_DRIVE_CLIENT_SECRET: optionalStr,
  SB_DRIVE_APP_SCOPE: z
    .enum(["file", "readonly", "full"])
    .optional()
    .transform((v) => v ?? "file"),
  SB_DRIVE_BROAD_SCOPE_ACK: bool(false),
  SB_DRIVE_MAX_LIBRARIES_PER_USER: int(3, 0, 50),
  SB_DRIVE_READ_ONLY: bool(false),
  SB_DRIVE_ALLOW_SHARED_UPLOADS: bool(false),
  SB_DRIVE_RPS_PER_CREDENTIAL: int(8, 1, 50),
  SB_DRIVE_MAX_STREAMS_PER_LIBRARY: int(4, 1, 16),
  SB_DRIVE_MAX_STREAMS_PER_USER: int(6, 1, 32),
  SB_DRIVE_MAX_STREAMS_GLOBAL: int(16, 1, 128),
  SB_DRIVE_CACHE_BYTES: int(2 * 1024 * MIB, 0, 1024 ** 4),
  SB_DRIVE_POLL_SECONDS: int(300, 0, 86_400).refine((v) => v === 0 || v >= 60, {
    message: "must be 0 or an integer between 60 and 86400",
  }),
  SB_DRIVE_FULL_SCAN_CRON: cron("0 4 * * 0"),
  SB_DRIVE_MAX_FILES: int(50_000, 1, 1_000_000),
  SB_DRIVE_PICKER_API_KEY: optionalStr,
  SB_DRIVE_PICKER_APP_ID: optionalStr,
  // Test bed only: redirect the Google endpoints (google/endpoints.ts). Unset in every real deployment.
  SB_GOOGLE_AUTH_URL: optionalStr,
  SB_GOOGLE_TOKEN_URL: optionalStr,
  SB_GOOGLE_REVOKE_URL: optionalStr,
  SB_GOOGLE_DRIVE_API_URL: optionalStr,
  SB_GOOGLE_DRIVE_UPLOAD_URL: optionalStr,
  SB_GOOGLE_ALLOW_PRIVATE: bool(false),
  SB_LIDARR_URL: optionalStr,
  SB_LIDARR_API_KEY: optionalStr,
  SB_LIDARR_LIBRARY_ID: optionalStr,
  SB_LIDARR_ROOT_FOLDER: optionalStr,
  SB_LIDARR_LIBRARY_SUBFOLDER: optionalStr,
  SB_LIDARR_QUALITY_PROFILE: optionalStr,
  SB_LIDARR_METADATA_PROFILE: optionalStr,
  SB_LIDARR_WEBHOOK_PASSWORD: optionalStr,
  SB_LIDARR_TIMEOUT_MS: int(15_000, 1000, 120_000),
  SB_LIDARR_POLL_SECONDS: int(120, 10, 86_400),
  SB_LIDARR_REQUESTS_PER_DAY: int(10, 0, 10_000),
  SB_LIDARR_MAX_OPEN: int(25, 1, 10_000),
  SB_LIDARR_STALE_DAYS: int(14, 1, 3650),
  SB_LIDARR_RESCAN_MINUTES: z.string().optional(),
  SB_MCP: z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === "") return false;
      if (["on", "true", "1", "yes"].includes(v)) return true;
      if (["off", "false", "0", "no"].includes(v)) return false;
      ctx.addIssue({ code: "custom", message: "must be on or off" });
      return z.NEVER;
    }),
  SB_MCP_ADMIN: z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === "") return "on" as const;
      if (["on", "true", "1", "yes"].includes(v)) return "on" as const;
      if (v === "read") return "read" as const;
      if (["off", "false", "0", "no"].includes(v)) return "off" as const;
      ctx.addIssue({ code: "custom", message: "must be on, read or off" });
      return z.NEVER;
    }),
  SB_WEB_DIR: optionalStr,
  SB_DEV_NO_CACHE: bool(false),
  SB_ALLOW_SCHEMA_DOWNGRADE: bool(false),
  SB_SHUTDOWN_DEADLINE_MS: int(25_000, 1_000, 600_000),
  SB_PASSKEYS: z
    .enum(["auto", "off"])
    .optional()
    .transform((v) => v ?? "auto"),
  SB_ANDROID_CERT_SHA256: optionalStr.transform((v, ctx) => {
    const out: string[] = [];
    for (const raw of (v ?? "").split(",")) {
      const t = raw.trim();
      if (!t) continue;
      const fp = normalizeCertFingerprint(t);
      if (!fp) {
        ctx.addIssue({
          code: "custom",
          message: "must be comma-separated SHA-256 certificate fingerprints (AA:BB:...:FF)",
        });
        return z.NEVER;
      }
      if (!out.includes(fp)) out.push(fp);
    }
    return out;
  }),
});

/** A SHA-256 fingerprint as `AA:BB:...` (32 bytes), from that form or plain hex; null if invalid. */
export function normalizeCertFingerprint(raw: string): string | null {
  const hex = raw.replace(/:/g, "").toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(hex)) return null;
  if (raw.includes(":") && !/^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/.test(raw)) return null;
  return (hex.match(/../g) as string[]).join(":");
}

/** https, or http on localhost / 127.0.0.1 / [::1] (development). */
function secureOrLoopback(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

/** Parse process env into a typed Config. Throws ConfigError listing every issue. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty strings as unset so `FOO=` in a compose file means "default".
  const cleaned: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) cleaned[k] = v === "" ? undefined : v;

  // A virtual-hosted bucket (`<bucket>.<region>.objects.example.com`) with no explicit endpoint
  // yields bucket, endpoint and region. Explicit SB_S3_* values always win.
  const derivedNotes: string[] = [];
  const vh =
    cleaned.SB_S3_ENDPOINT === undefined && cleaned.SB_S3_BUCKET?.includes(".")
      ? parseVirtualHostBucket(cleaned.SB_S3_BUCKET)
      : undefined;
  if (vh) {
    cleaned.SB_S3_BUCKET = vh.bucket;
    cleaned.SB_S3_ENDPOINT = vh.endpoint;
    derivedNotes.push(`bucket=${vh.bucket}`, `endpoint=${vh.endpoint}`);
    if (cleaned.SB_S3_REGION === undefined && vh.region) {
      cleaned.SB_S3_REGION = vh.region;
      derivedNotes.push(`region=${vh.region}`);
    }
  }

  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((i) => `${i.path.join(".") || "(env)"}: ${i.message}`),
    );
  }
  const e = parsed.data;
  const warnings: string[] = [];
  if (e.SB_DEV_NO_CACHE) {
    warnings.push(
      "SB_DEV_NO_CACHE is on: the web app is served with no-store and devices are told to drop " +
        "their app caches. Development only; turn it off for production.",
    );
  }
  if (derivedNotes.length > 0) {
    warnings.push(
      `SB_S3_BUCKET was a virtual-hosted address; using ${derivedNotes.join(", ")}. ` +
        "Set SB_S3_ENDPOINT and SB_S3_REGION to override.",
    );
  }

  const dataDir = e.SB_DATA_DIR;
  const s3: S3Settings = {
    endpoint: e.SB_S3_ENDPOINT,
    region: e.SB_S3_REGION,
    bucket: e.SB_S3_BUCKET,
    accessKeyId: e.SB_S3_ACCESS_KEY_ID,
    secretAccessKey: e.SB_S3_SECRET_ACCESS_KEY,
    forcePathStyle: e.SB_S3_FORCE_PATH_STYLE,
    readOnly: e.SB_S3_READ_ONLY,
  };

  const localDir = e.SB_BACKUP_LOCAL_DIR ?? join(dataDir, "backups");
  let prefix = e.SB_BACKUP_S3_PREFIX.replace(/^\/+/, "");
  if (prefix && !prefix.endsWith("/")) prefix += "/";
  const backupBucket = e.SB_BACKUP_S3_BUCKET ?? s3.bucket;

  // Separate backup credentials: a key pair or nothing. Media keys never go to another endpoint.
  const bkKey = e.SB_BACKUP_S3_ACCESS_KEY_ID;
  const bkSecret = e.SB_BACKUP_S3_SECRET_ACCESS_KEY;
  const bkIssues: string[] = [];
  if (Boolean(bkKey) !== Boolean(bkSecret)) {
    bkIssues.push(
      "SB_BACKUP_S3_ACCESS_KEY_ID and SB_BACKUP_S3_SECRET_ACCESS_KEY: set both or neither",
    );
  }
  if (e.SB_BACKUP_S3_ENDPOINT && !(bkKey && bkSecret)) {
    bkIssues.push(
      "SB_BACKUP_S3_ENDPOINT: needs SB_BACKUP_S3_ACCESS_KEY_ID and SB_BACKUP_S3_SECRET_ACCESS_KEY " +
        "(the media keys are never sent to a different endpoint)",
    );
  }
  if (bkIssues.length > 0) throw new ConfigError(bkIssues);
  const backupS3: S3Settings | undefined =
    bkKey && bkSecret
      ? {
          endpoint: e.SB_BACKUP_S3_ENDPOINT ?? s3.endpoint,
          region: e.SB_BACKUP_S3_REGION ?? s3.region,
          bucket: backupBucket,
          accessKeyId: bkKey,
          secretAccessKey: bkSecret,
          forcePathStyle: e.SB_BACKUP_S3_FORCE_PATH_STYLE ?? s3.forcePathStyle,
          readOnly: false,
        }
      : undefined;
  if (
    !backupS3 &&
    (e.SB_BACKUP_S3_REGION !== undefined || e.SB_BACKUP_S3_FORCE_PATH_STYLE !== undefined)
  ) {
    warnings.push(
      "SB_BACKUP_S3_REGION and SB_BACKUP_S3_FORCE_PATH_STYLE are ignored without " +
        "SB_BACKUP_S3_ACCESS_KEY_ID and SB_BACKUP_S3_SECRET_ACCESS_KEY.",
    );
  }
  const sameBucket =
    backupBucket === s3.bucket && (backupS3?.endpoint ?? s3.endpoint) === s3.endpoint;

  let target: BackupTarget;
  if (e.SB_BACKUP_TARGET === "local") {
    target = { kind: "local", dir: localDir };
  } else if (s3.readOnly && sameBucket && !backupS3) {
    target = { kind: "local", dir: localDir };
    warnings.push(
      "SB_S3_READ_ONLY=true and the backup bucket is the media bucket: backups fall back to local storage. " +
        "Set SB_BACKUP_S3_BUCKET to a separate bucket to back up to S3.",
    );
  } else {
    target = { kind: "s3", bucket: backupBucket, prefix, sameBucketAsMedia: sameBucket };
  }
  if (target.kind === "local") {
    warnings.push(
      `Backups are stored locally only (${target.dir}); they do not survive loss of this host.`,
    );
  }

  if (e.SB_MUSICBRAINZ_ENABLED && !e.SB_MUSICBRAINZ_CONTACT) {
    throw new ConfigError([
      "SB_MUSICBRAINZ_CONTACT: is required when SB_MUSICBRAINZ_ENABLED=true " +
        "(an email address or project URL for the User-Agent that MusicBrainz asks for)",
    ]);
  }

  if (e.SB_SESSION_MAX_DAYS < e.SB_SESSION_IDLE_DAYS) {
    warnings.push(
      "SB_SESSION_MAX_DAYS is shorter than SB_SESSION_IDLE_DAYS: sessions end at the absolute limit.",
    );
  }
  const badWorkerIps = (e.SB_WORKER_ALLOW_IPS ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0)
    .filter((x) => {
      const [addr = "", bits, ...rest] = x.split("/");
      const fam = isIP(addr);
      if (fam === 0 || rest.length > 0) return true;
      if (bits === undefined) return false;
      return !/^\d{1,3}$/.test(bits) || Number(bits) > (fam === 6 ? 128 : 32);
    });
  if (badWorkerIps.length > 0) {
    throw new ConfigError([
      `SB_WORKER_ALLOW_IPS: cannot parse ${badWorkerIps.map((x) => `"${x}"`).join(", ")} (use IPs or CIDRs, comma separated)`,
    ]);
  }
  const allow = parseAllowList(e.SB_PODCAST_ALLOW_HOSTS);
  if (allow.invalid.length > 0) {
    throw new ConfigError([
      `SB_PODCAST_ALLOW_HOSTS: cannot parse ${allow.invalid.map((x) => `"${x}"`).join(", ")} ` +
        "(use host names, IPs, host:port or CIDRs, comma separated)",
    ]);
  }
  if (!allow.list.empty) {
    warnings.push(
      `SB_PODCAST_ALLOW_HOSTS exempts ${allow.list.entries.join(", ")} from the podcast address and ` +
        "port rules: feeds and enclosures on those hosts can reach private networks. Treat this as a security decision.",
    );
  }
  const cookieSecure = e.SB_COOKIE_SECURE ?? e.SB_PUBLIC_URL.startsWith("https:");

  const trustedProxies = (e.SB_TRUSTED_PROXIES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (e.SB_CLIENT_IP_HEADER && trustedProxies.length === 0) {
    warnings.push(
      "SB_CLIENT_IP_HEADER is set but SB_TRUSTED_PROXIES is empty: the header is ignored " +
        "(it is only honoured when the direct peer is a trusted proxy).",
    );
  }

  const upIssues: string[] = [];
  const stagingPrefix =
    normalizeUploadPrefix(e.SB_UPLOAD_STAGING_PREFIX, "SB_UPLOAD_STAGING_PREFIX", upIssues) ??
    "incoming/";
  const userLibraryPrefix = e.SB_USER_LIBRARY_PREFIX
    ? normalizeUploadPrefix(e.SB_USER_LIBRARY_PREFIX, "SB_USER_LIBRARY_PREFIX", upIssues)
    : undefined;
  const userLibraryBucket = e.SB_USER_LIBRARY_BUCKET ?? s3.bucket;
  // Separate upload credentials: a key pair or nothing. Media keys never go to another endpoint.
  const upKey = e.SB_UPLOADS_S3_ACCESS_KEY_ID;
  const upSecret = e.SB_UPLOADS_S3_SECRET_ACCESS_KEY;
  if (Boolean(upKey) !== Boolean(upSecret)) {
    upIssues.push(
      "SB_UPLOADS_S3_ACCESS_KEY_ID and SB_UPLOADS_S3_SECRET_ACCESS_KEY: set both or neither",
    );
  }
  if (e.SB_UPLOADS_S3_ENDPOINT && !(upKey && upSecret)) {
    upIssues.push(
      "SB_UPLOADS_S3_ENDPOINT: needs SB_UPLOADS_S3_ACCESS_KEY_ID and SB_UPLOADS_S3_SECRET_ACCESS_KEY " +
        "(the media keys are never sent to a different endpoint)",
    );
  }
  if (upKey && upSecret) {
    if (!e.SB_USER_LIBRARY_BUCKET) {
      upIssues.push(
        "SB_UPLOADS_S3_ACCESS_KEY_ID: needs SB_USER_LIBRARY_BUCKET (the bucket it writes to)",
      );
    } else if (userLibraryBucket === s3.bucket) {
      upIssues.push(
        "SB_USER_LIBRARY_BUCKET: must differ from the media bucket when SB_UPLOADS_S3_* is set",
      );
    }
  }
  const uploadsS3: S3Settings | undefined =
    upKey && upSecret
      ? {
          endpoint: e.SB_UPLOADS_S3_ENDPOINT ?? s3.endpoint,
          region: e.SB_UPLOADS_S3_REGION ?? s3.region,
          bucket: userLibraryBucket,
          accessKeyId: upKey,
          secretAccessKey: upSecret,
          forcePathStyle: e.SB_UPLOADS_S3_FORCE_PATH_STYLE ?? s3.forcePathStyle,
          readOnly: false,
        }
      : undefined;
  if (
    !uploadsS3 &&
    (e.SB_UPLOADS_S3_REGION !== undefined || e.SB_UPLOADS_S3_FORCE_PATH_STYLE !== undefined)
  ) {
    warnings.push(
      "SB_UPLOADS_S3_REGION and SB_UPLOADS_S3_FORCE_PATH_STYLE are ignored without " +
        "SB_UPLOADS_S3_ACCESS_KEY_ID and SB_UPLOADS_S3_SECRET_ACCESS_KEY.",
    );
  }
  // The janitor deletes unknown objects under staging, so it must never reach backups.
  if (
    target.kind === "s3" &&
    (target.bucket === s3.bucket || target.bucket === userLibraryBucket) &&
    overlaps(stagingPrefix, target.prefix)
  ) {
    upIssues.push(
      "SB_UPLOAD_STAGING_PREFIX: must not overlap the backup prefix (SB_BACKUP_S3_PREFIX) in a shared bucket",
    );
  }
  if (userLibraryPrefix) {
    if (userLibraryBucket === s3.bucket && overlaps(userLibraryPrefix, stagingPrefix)) {
      upIssues.push(
        "SB_USER_LIBRARY_PREFIX: must not overlap SB_UPLOAD_STAGING_PREFIX when they share a bucket",
      );
    }
    if (
      target.kind === "s3" &&
      target.bucket === userLibraryBucket &&
      overlaps(userLibraryPrefix, target.prefix)
    ) {
      upIssues.push(
        "SB_USER_LIBRARY_PREFIX: must not overlap the backup prefix (SB_BACKUP_S3_PREFIX)",
      );
    }
    if (s3.readOnly && !uploadsS3) {
      warnings.push(
        "SB_S3_READ_ONLY=true with SB_USER_LIBRARY_PREFIX set: user libraries are off while storage is read-only.",
      );
    }
  }
  if (upIssues.length > 0) throw new ConfigError(upIssues);

  if (e.SB_MCP && !secureOrLoopback(e.SB_PUBLIC_URL)) {
    throw new ConfigError([
      "SB_MCP=on: SB_PUBLIC_URL must be https (or http://localhost) because OAuth clients " +
        "and the MCP endpoint are addressed by it",
    ]);
  }
  const drive = buildDriveSettings(e, dataDir, warnings);
  {
    // Caches on the data volume share it with the database, backup temp files and local snapshots.
    const sharesDir = e.SB_SHARES_DIR ?? join(dataDir, "shares");
    const budgets: Record<string, number> = {};
    if (e.SB_SHARES_ENABLED && !relative(dataDir, sharesDir).startsWith("..")) {
      budgets.SB_SHARE_CACHE_MAX_MB = e.SB_SHARE_CACHE_MAX_MB * MIB;
    }
    if (e.SB_PODCASTS_ENABLED) budgets.SB_PODCAST_CACHE_MB = e.SB_PODCAST_CACHE_MB * MIB;
    if (e.SB_DRIVE_ENABLED) budgets.SB_DRIVE_CACHE_BYTES = e.SB_DRIVE_CACHE_BYTES;
    try {
      const fs = statfsSync(dataDir);
      const w = cacheBudgetWarning(budgets, fs.blocks * fs.bsize);
      if (w) warnings.push(w);
    } catch {
      // The data dir may not exist yet (first start); nothing to compare.
    }
  }
  const lidarr = buildLidarrSettings(e, warnings);

  return {
    dataDir,
    dbPath: join(dataDir, "soundbucket.db"),
    tmpDir: join(dataDir, "tmp"),
    host: e.SB_HOST,
    port: e.SB_PORT,
    publicUrl: e.SB_PUBLIC_URL.replace(/\/+$/, ""),
    logLevel: e.SB_LOG_LEVEL,
    logPretty: e.SB_LOG_PRETTY,
    trustedProxies,
    clientIpHeader: e.SB_CLIENT_IP_HEADER,
    metricsToken: e.SB_METRICS_TOKEN,
    secretKey: e.SB_SECRET_KEY,
    auth: {
      requireTotp: e.SB_REQUIRE_TOTP,
      sessionIdleDays: e.SB_SESSION_IDLE_DAYS,
      sessionMaxDays: e.SB_SESSION_MAX_DAYS,
      inviteDefaultHours: e.SB_INVITE_DEFAULT_HOURS,
      cookieSecure,
      auditRetentionDays: e.SB_AUDIT_RETENTION_DAYS,
    },
    s3,
    backup: {
      target,
      s3: target.kind === "s3" ? backupS3 : undefined,
      cron: e.SB_BACKUP_CRON,
      verifyCron: e.SB_BACKUP_VERIFY_CRON,
      keepRecent: e.SB_BACKUP_KEEP_RECENT,
      keepWeekly: e.SB_BACKUP_KEEP_WEEKLY,
      keepMonthly: e.SB_BACKUP_KEEP_MONTHLY,
      maxAgeHours: e.SB_BACKUP_MAX_AGE_HOURS,
      autoRestore: e.SB_AUTO_RESTORE,
    },
    artDir: e.SB_ART_DIR ?? join(dataDir, "art"),
    scan: {
      cron: e.SB_SCAN_CRON,
      onStart: e.SB_SCAN_ON_START,
      probeConcurrency: e.SB_SCAN_PROBE_CONCURRENCY,
      probeTimeoutSeconds: e.SB_PROBE_TIMEOUT_SECONDS,
      missingGraceHours: e.SB_SCAN_MISSING_GRACE_HOURS,
      purgeHoldPercent: e.SB_SCAN_PURGE_HOLD_PERCENT,
      purgeHoldMinFiles: e.SB_SCAN_PURGE_HOLD_MIN_FILES,
      ffprobePath: e.SB_FFPROBE_PATH,
      ffmpegPath: e.SB_FFMPEG_PATH,
    },
    stream: { urlTtlSeconds: e.SB_STREAM_URL_TTL_SECONDS },
    downloads: {
      maxPerUser: e.SB_DOWNLOAD_MAX_PER_USER,
      maxBgPerUser: e.SB_DOWNLOAD_MAX_BG_PER_USER,
    },
    audnexus: {
      enabled: e.SB_AUDNEXUS_ENABLED,
      url: e.SB_AUDNEXUS_URL.replace(/\/+$/, ""),
      region: e.SB_AUDNEXUS_REGION,
    },
    musicbrainz: {
      enabled: e.SB_MUSICBRAINZ_ENABLED,
      contact: e.SB_MUSICBRAINZ_CONTACT,
      url: e.SB_MUSICBRAINZ_URL.replace(/\/+$/, ""),
      coverartUrl: e.SB_COVERART_URL.replace(/\/+$/, ""),
      cron: e.SB_MUSICBRAINZ_CRON,
      batch: e.SB_MUSICBRAINZ_BATCH,
    },
    plays: { minSeconds: e.SB_PLAY_MIN_SECONDS },
    likes: { max: e.SB_LIKES_MAX },
    shares: {
      enabled: e.SB_SHARES_ENABLED,
      maxMusicSeconds: e.SB_SHARE_MAX_MUSIC_SECONDS,
      maxSpokenSeconds: e.SB_SHARE_MAX_SPOKEN_SECONDS,
      ttlDays: e.SB_SHARE_TTL_DAYS,
      maxActivePerUser: e.SB_SHARE_MAX_ACTIVE_PER_USER,
      maxPlaylistTracks: e.SB_SHARE_PLAYLIST_MAX_TRACKS,
      cacheMaxMb: e.SB_SHARE_CACHE_MAX_MB,
      cacheIdleDays: e.SB_SHARE_CACHE_IDLE_DAYS,
      dir: e.SB_SHARES_DIR ?? join(dataDir, "shares"),
    },
    playlists: { maxPerUser: e.SB_PLAYLIST_MAX_PER_USER, maxTracks: e.SB_PLAYLIST_MAX_TRACKS },
    podcasts: {
      enabled: e.SB_PODCASTS_ENABLED,
      pollCron: e.SB_PODCAST_POLL_CRON,
      pollMinutes: e.SB_PODCAST_POLL_MINUTES,
      pollBatch: e.SB_PODCAST_POLL_BATCH,
      pollConcurrency: e.SB_PODCAST_POLL_CONCURRENCY,
      maxFeedMb: e.SB_PODCAST_MAX_FEED_MB,
      maxEpisodesPerFeed: e.SB_PODCAST_MAX_EPISODES_PER_FEED,
      maxFeedElements: e.SB_PODCAST_MAX_FEED_ELEMENTS,
      maxEpisodeMb: e.SB_PODCAST_MAX_EPISODE_MB,
      preserveConcurrency: e.SB_PODCAST_PRESERVE_CONCURRENCY,
      retentionGraceHours: e.SB_PODCAST_RETENTION_GRACE_HOURS,
      backfillMax: e.SB_PODCAST_BACKFILL_MAX,
      proxyAll: e.SB_PODCAST_PROXY_ALL,
      proxyMaxPerUser: e.SB_PODCAST_PROXY_MAX_PER_USER,
      allowHosts: allow.list,
      searchEnabled: e.SB_PODCAST_SEARCH_ENABLED,
      searchUrl: e.SB_PODCAST_SEARCH_URL,
      searchCountry: e.SB_PODCAST_SEARCH_COUNTRY.toUpperCase(),
      cacheMb: e.SB_PODCAST_CACHE_MB,
      extractTimeoutSeconds: e.SB_PODCAST_EXTRACT_TIMEOUT_SECONDS,
    },
    skip: {
      sponsorblockEnabled: e.SB_SPONSORBLOCK_ENABLED,
      sponsorblockUrl: e.SB_SPONSORBLOCK_URL.replace(/\/+$/, ""),
      sponsorblockPrefixLen: e.SB_SPONSORBLOCK_PREFIX_LEN,
      sponsorblockRps: e.SB_SPONSORBLOCK_RPS,
      sponsorblockMinVotes: e.SB_SPONSORBLOCK_MIN_VOTES,
      reportThreshold: e.SB_SKIP_REPORT_THRESHOLD,
      aiAutoSkipMinConfidence: e.SB_AI_AUTO_SKIP_MIN_CONFIDENCE,
    },
    youtube: {
      forceDisabled: e.SB_YOUTUBE_DISABLE,
      ytdlpPath: e.SB_YT_DLP_PATH,
      bakedPath: e.SB_YT_DLP_BAKED_PATH,
      autoUpdate: e.SB_YT_AUTO_UPDATE,
      workerAllowIps: (e.SB_WORKER_ALLOW_IPS ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter((x) => x.length > 0),
      channel: e.SB_YT_DLP_CHANNEL,
      cookiesFile: e.SB_YT_COOKIES_FILE,
      maxSources: e.SB_YT_MAX_SOURCES,
      backfillMax: e.SB_YT_BACKFILL_MAX,
      pollMinMinutes: e.SB_YT_POLL_MIN_MINUTES,
      listLimit: e.SB_YT_LIST_LIMIT,
      concurrency: e.SB_YT_CONCURRENCY,
      minIntervalSeconds: e.SB_YT_MIN_INTERVAL_SECONDS,
      maxDownloadsPerHour: e.SB_YT_MAX_DOWNLOADS_PER_HOUR,
      limitRateKbps: e.SB_YT_LIMIT_RATE_KBPS,
      jobTimeoutMinutes: e.SB_YT_JOB_TIMEOUT_MIN,
      maxMb: e.SB_YT_MAX_MB,
      botRetryMax: e.SB_YT_BOT_RETRY_MAX,
      breakThreshold: e.SB_YT_BREAK_THRESHOLD,
      jsRuntime: e.SB_YT_JS_RUNTIME,
      workerRpm: e.SB_YT_WORKER_RPM,
      leaseSeconds: e.SB_YT_LEASE_SECONDS,
      uploadChunkBytes: e.SB_YT_UPLOAD_CHUNK_MB * 1024 * 1024,
      workerStaleMinutes: e.SB_YT_WORKER_STALE_MIN,
      claimWaitSeconds: e.SB_YT_WORKER_CLAIM_WAIT_SECONDS,
    },
    uploads: {
      enabled: e.SB_UPLOADS_ENABLED,
      chunkBytes: e.SB_UPLOAD_CHUNK_BYTES,
      maxFileBytes: e.SB_UPLOAD_MAX_FILE_BYTES,
      maxCoverBytes: e.SB_UPLOAD_MAX_COVER_BYTES,
      maxFiles: e.SB_UPLOAD_MAX_FILES,
      maxSessionsPerUser: e.SB_UPLOAD_MAX_SESSIONS_PER_USER,
      maxParallelPerUser: e.SB_UPLOAD_MAX_PARALLEL_PER_USER,
      maxParallelGlobal: e.SB_UPLOAD_MAX_PARALLEL_GLOBAL,
      sessionTtlHours: e.SB_UPLOAD_SESSION_TTL_HOURS,
      stagingPrefix,
      janitorCron: e.SB_UPLOAD_JANITOR_CRON,
      historyDays: e.SB_UPLOAD_HISTORY_DAYS,
      userLibraryBucket,
      userLibraryPrefix,
      s3: uploadsS3,
    },
    drive,
    lidarr,
    mcp: { enabled: e.SB_MCP, admin: e.SB_MCP_ADMIN },
    webDir: e.SB_WEB_DIR,
    devNoCache: e.SB_DEV_NO_CACHE,
    allowSchemaDowngrade: e.SB_ALLOW_SCHEMA_DOWNGRADE,
    shutdownDeadlineMs: e.SB_SHUTDOWN_DEADLINE_MS,
    androidCertSha256: e.SB_ANDROID_CERT_SHA256,
    passkeys: resolvePasskeyRp(
      e.SB_PUBLIC_URL.replace(/\/+$/, ""),
      e.SB_ANDROID_CERT_SHA256,
      e.SB_PASSKEYS,
    ),
    warnings,
  };
}

type DriveEnv = z.infer<typeof envSchema>;

/**
 * `SB_LIDARR_RESCAN_MINUTES`: comma-separated minutes, ascending, 1 to 1440, at most 6 values.
 * Unset or empty: 2,5,15. `0` or `off`: no follow-up scans.
 */
export function parseRescanMinutes(raw: string | undefined): number[] {
  if (raw === undefined) return [2, 5, 15];
  const v = raw.trim().toLowerCase();
  if (v === "") return [2, 5, 15];
  if (v === "0" || v === "off") return [];
  const parts = v.split(",").map((x) => x.trim());
  const nums = parts.map((x) => (/^\d+$/.test(x) ? Number(x) : Number.NaN));
  const ok =
    nums.length <= 6 &&
    nums.every(
      (n, i) =>
        Number.isInteger(n) && n >= 1 && n <= 1440 && (i === 0 || n > (nums[i - 1] as number)),
    );
  if (!ok) {
    throw new ConfigError([
      "SB_LIDARR_RESCAN_MINUTES: must be up to 6 ascending whole minutes from 1 to 1440, e.g. 2,5,15 (or off)",
    ]);
  }
  return nums;
}

/** Validate and shape the Phase 7 settings (PHASE7-SPEC 7a.1). Throws ConfigError. */
function buildLidarrSettings(e: DriveEnv, warnings: string[]): LidarrSettings {
  const base = {
    timeoutMs: e.SB_LIDARR_TIMEOUT_MS,
    pollSeconds: e.SB_LIDARR_POLL_SECONDS,
    requestsPerDay: e.SB_LIDARR_REQUESTS_PER_DAY,
    maxOpen: e.SB_LIDARR_MAX_OPEN,
    staleDays: e.SB_LIDARR_STALE_DAYS,
    rescanMinutes: parseRescanMinutes(e.SB_LIDARR_RESCAN_MINUTES),
  };
  if (!e.SB_LIDARR_URL) {
    const stray = (
      [
        ["SB_LIDARR_API_KEY", e.SB_LIDARR_API_KEY],
        ["SB_LIDARR_LIBRARY_ID", e.SB_LIDARR_LIBRARY_ID],
        ["SB_LIDARR_ROOT_FOLDER", e.SB_LIDARR_ROOT_FOLDER],
        ["SB_LIDARR_LIBRARY_SUBFOLDER", e.SB_LIDARR_LIBRARY_SUBFOLDER],
        ["SB_LIDARR_WEBHOOK_PASSWORD", e.SB_LIDARR_WEBHOOK_PASSWORD],
      ] as const
    )
      .filter(([, v]) => v !== undefined)
      .map(([k]) => k);
    if (stray.length > 0) {
      warnings.push(
        `${stray.join(", ")} ignored: SB_LIDARR_URL is not set, so Lidarr is disabled.`,
      );
    }
    return { enabled: false, ...base };
  }
  const issues: string[] = [];
  let origin: string | undefined;
  try {
    const u = new URL(e.SB_LIDARR_URL);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      issues.push("SB_LIDARR_URL: must be http or https");
    } else if (u.username || u.password) {
      issues.push("SB_LIDARR_URL: must not contain credentials");
    } else if (u.search || u.hash) {
      issues.push("SB_LIDARR_URL: must not contain a query or fragment");
    } else {
      origin = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
    }
  } catch {
    issues.push("SB_LIDARR_URL: must be a valid URL");
  }
  if (!e.SB_LIDARR_API_KEY) issues.push("SB_LIDARR_API_KEY: is required when SB_LIDARR_URL is set");
  if (!e.SB_LIDARR_LIBRARY_ID) {
    issues.push("SB_LIDARR_LIBRARY_ID: is required when SB_LIDARR_URL is set");
  }
  if (!e.SB_LIDARR_ROOT_FOLDER) {
    issues.push("SB_LIDARR_ROOT_FOLDER: is required when SB_LIDARR_URL is set");
  } else if (!e.SB_LIDARR_ROOT_FOLDER.startsWith("/")) {
    issues.push("SB_LIDARR_ROOT_FOLDER: must be an absolute path as Lidarr sees it, e.g. /music");
  }
  const sub = (e.SB_LIDARR_LIBRARY_SUBFOLDER ?? "").replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (
    sub !== "" &&
    (sub.split("/").some((seg) => seg === "" || seg === "." || seg === "..") ||
      // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters on purpose
      /[\u0000-\u001f]/.test(sub))
  ) {
    issues.push(
      "SB_LIDARR_LIBRARY_SUBFOLDER: must be a plain folder path inside the library, e.g. Lidarr",
    );
  }
  if (e.SB_LIDARR_WEBHOOK_PASSWORD && e.SB_LIDARR_WEBHOOK_PASSWORD.length < 24) {
    issues.push("SB_LIDARR_WEBHOOK_PASSWORD: must be at least 24 characters");
  }
  if (issues.length > 0) throw new ConfigError(issues);
  if (!e.SB_LIDARR_WEBHOOK_PASSWORD) {
    warnings.push(
      "SB_LIDARR_WEBHOOK_PASSWORD is not set: the Lidarr webhook is off and new music is picked up by the scheduled scan only.",
    );
  }
  return {
    enabled: true,
    url: origin,
    apiKey: e.SB_LIDARR_API_KEY,
    libraryId: e.SB_LIDARR_LIBRARY_ID,
    rootFolder: (e.SB_LIDARR_ROOT_FOLDER as string).replace(/\/+$/, "") || "/",
    librarySubfolder: sub === "" ? "" : `${sub}/`,
    qualityProfile: e.SB_LIDARR_QUALITY_PROFILE,
    metadataProfile: e.SB_LIDARR_METADATA_PROFILE,
    webhookPassword: e.SB_LIDARR_WEBHOOK_PASSWORD,
    ...base,
  };
}

/** Validate and shape the Phase 6 settings (PHASE6-SPEC 6a.1). Throws ConfigError. */
/** Room kept for the database, backup temp files and local snapshots when checking cache budgets. */
export const DATA_VOLUME_MARGIN_BYTES = 1024 * MIB;

/**
 * A warning when the cache budgets plus `DATA_VOLUME_MARGIN_BYTES` do not fit the data volume:
 * full caches would leave the database no room, and SQLite stops writing on a full disk.
 */
export function cacheBudgetWarning(
  budgets: Record<string, number>,
  volumeBytes: number,
): string | undefined {
  const total = Object.values(budgets).reduce((a, b) => a + b, 0);
  if (volumeBytes <= 0 || total + DATA_VOLUME_MARGIN_BYTES <= volumeBytes) return undefined;
  const gib = (n: number) => `${(n / (1024 * MIB)).toFixed(1)} GiB`;
  const parts = Object.entries(budgets)
    .map(([k, v]) => `${k} ${gib(v)}`)
    .join(", ");
  return (
    `Cache budgets (${parts}) plus ${gib(DATA_VOLUME_MARGIN_BYTES)} for the database do not fit the ` +
    `data volume (${gib(volumeBytes)}). Lower the budgets or grow the volume: a full disk stops all database writes.`
  );
}

function buildDriveSettings(e: DriveEnv, dataDir: string, warnings: string[]): DriveSettings {
  const issues: string[] = [];
  const modes: DriveMode[] = [];
  for (const raw of e.SB_DRIVE_MODES.split(",")) {
    const m = raw.trim().toLowerCase();
    if (!m) continue;
    if (!(DRIVE_MODES as readonly string[]).includes(m)) {
      issues.push(`SB_DRIVE_MODES: unknown mode "${m}" (use byo, service_account, server)`);
    } else if (!modes.includes(m as DriveMode)) {
      modes.push(m as DriveMode);
    }
  }
  if (Boolean(e.SB_DRIVE_CLIENT_ID) !== Boolean(e.SB_DRIVE_CLIENT_SECRET)) {
    issues.push("SB_DRIVE_CLIENT_ID and SB_DRIVE_CLIENT_SECRET: set both or neither");
  }
  if (modes.includes("server") && !(e.SB_DRIVE_CLIENT_ID && e.SB_DRIVE_CLIENT_SECRET)) {
    issues.push(
      "SB_DRIVE_MODES contains server: SB_DRIVE_CLIENT_ID and SB_DRIVE_CLIENT_SECRET are required",
    );
  }
  if (e.SB_DRIVE_APP_SCOPE !== "file" && !e.SB_DRIVE_BROAD_SCOPE_ACK) {
    issues.push(
      `SB_DRIVE_APP_SCOPE=${e.SB_DRIVE_APP_SCOPE} is a restricted Google scope: set ` +
        "SB_DRIVE_BROAD_SCOPE_ACK=true to confirm you know it needs Google verification and an annual " +
        "security assessment, or shows the unverified-app warning with a 100-user cap",
    );
  }
  const googleEndpoints = parseGoogleOverrides(e, issues, warnings);
  if (issues.length > 0) throw new ConfigError(issues);

  const publicUrl = e.SB_PUBLIC_URL.replace(/\/+$/, "");
  if (e.SB_DRIVE_ENABLED) {
    let ok = false;
    try {
      const u = new URL(publicUrl);
      ok = u.protocol === "https:" || (u.protocol === "http:" && u.hostname === "localhost");
    } catch {
      ok = false;
    }
    if (!ok) {
      warnings.push(
        "SB_DRIVE_ENABLED=true but SB_PUBLIC_URL is not https (or http://localhost): Google rejects " +
          "other OAuth redirect URIs, so connecting with OAuth will fail.",
      );
    }
    if (e.SB_DRIVE_CACHE_BYTES > 0) {
      try {
        const fs = statfsSync(dataDir);
        if (e.SB_DRIVE_CACHE_BYTES > fs.bavail * fs.bsize) {
          warnings.push(
            "SB_DRIVE_CACHE_BYTES is larger than the free space of the data volume; lower it or free space.",
          );
        }
      } catch {
        // The data dir may not exist yet (first start); nothing to compare.
      }
    }
  }
  return {
    enabled: e.SB_DRIVE_ENABLED,
    modes,
    clientId: e.SB_DRIVE_CLIENT_ID,
    clientSecret: e.SB_DRIVE_CLIENT_SECRET,
    appScope: e.SB_DRIVE_APP_SCOPE,
    broadScopeAck: e.SB_DRIVE_BROAD_SCOPE_ACK,
    maxLibrariesPerUser: e.SB_DRIVE_MAX_LIBRARIES_PER_USER,
    readOnly: e.SB_DRIVE_READ_ONLY,
    allowSharedUploads: e.SB_DRIVE_ALLOW_SHARED_UPLOADS,
    rpsPerCredential: e.SB_DRIVE_RPS_PER_CREDENTIAL,
    maxStreamsPerLibrary: e.SB_DRIVE_MAX_STREAMS_PER_LIBRARY,
    maxStreamsPerUser: e.SB_DRIVE_MAX_STREAMS_PER_USER,
    maxStreamsGlobal: e.SB_DRIVE_MAX_STREAMS_GLOBAL,
    cacheBytes: e.SB_DRIVE_CACHE_BYTES,
    pollSeconds: e.SB_DRIVE_POLL_SECONDS,
    fullScanCron: e.SB_DRIVE_FULL_SCAN_CRON,
    maxFiles: e.SB_DRIVE_MAX_FILES,
    pickerApiKey: e.SB_DRIVE_PICKER_API_KEY,
    pickerAppId: e.SB_DRIVE_PICKER_APP_ID,
    redirectUri: `${publicUrl}/api/drive/oauth/callback`,
    googleEndpoints,
  };
}

const GOOGLE_OVERRIDES = [
  ["SB_GOOGLE_AUTH_URL", "authUrl"],
  ["SB_GOOGLE_TOKEN_URL", "tokenUrl"],
  ["SB_GOOGLE_REVOKE_URL", "revokeUrl"],
  ["SB_GOOGLE_DRIVE_API_URL", "driveApi"],
  ["SB_GOOGLE_DRIVE_UPLOAD_URL", "driveUpload"],
] as const;

/**
 * The test-only `SB_GOOGLE_*_URL` overrides: each an absolute https URL with no credentials, query or
 * fragment. Any override is a startup warning; `SB_GOOGLE_ALLOW_PRIVATE` needs at least one.
 */
function parseGoogleOverrides(e: DriveEnv, issues: string[], warnings: string[]): GoogleEndpoints {
  const o: GoogleOverrides = { allowPrivate: e.SB_GOOGLE_ALLOW_PRIVATE };
  const set: string[] = [];
  for (const [env, key] of GOOGLE_OVERRIDES) {
    const raw = e[env];
    if (raw === undefined) continue;
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      issues.push(`${env}: must be an absolute https URL`);
      continue;
    }
    if (u.protocol !== "https:") issues.push(`${env}: must be an https URL`);
    else if (u.username || u.password) issues.push(`${env}: must not contain credentials`);
    else if (u.search || u.hash) issues.push(`${env}: must not contain a query or fragment`);
    else {
      o[key] = raw;
      set.push(`${env}=${u.origin}${u.pathname}`);
    }
  }
  if (e.SB_GOOGLE_ALLOW_PRIVATE && set.length === 0) {
    issues.push(
      "SB_GOOGLE_ALLOW_PRIVATE: only applies with an SB_GOOGLE_*_URL override (test bed only)",
    );
  }
  if (set.length === 0) return PRODUCTION_ENDPOINTS;
  warnings.push(
    `Google endpoints overridden (test bed only, never in production): ${set.join(", ")}` +
      (e.SB_GOOGLE_ALLOW_PRIVATE
        ? "; SB_GOOGLE_ALLOW_PRIVATE lets these hosts resolve to private addresses"
        : ""),
  );
  return googleEndpointsFrom(o);
}

const REDACTED = "[redacted]";

/** Copy of the config safe to print: secrets replaced. */
export function redactConfig(config: Config): Record<string, unknown> {
  return {
    ...config,
    metricsToken: config.metricsToken ? REDACTED : undefined,
    secretKey: REDACTED,
    s3: { ...config.s3, accessKeyId: REDACTED, secretAccessKey: REDACTED },
    backup: {
      ...config.backup,
      s3: config.backup.s3
        ? { ...config.backup.s3, accessKeyId: REDACTED, secretAccessKey: REDACTED }
        : undefined,
    },
    uploads: {
      ...config.uploads,
      s3: config.uploads.s3
        ? { ...config.uploads.s3, accessKeyId: REDACTED, secretAccessKey: REDACTED }
        : undefined,
    },
    drive: {
      ...config.drive,
      clientSecret: config.drive.clientSecret ? REDACTED : undefined,
    },
    lidarr: {
      ...config.lidarr,
      apiKey: config.lidarr.apiKey ? REDACTED : undefined,
      webhookPassword: config.lidarr.webhookPassword ? REDACTED : undefined,
    },
  };
}
