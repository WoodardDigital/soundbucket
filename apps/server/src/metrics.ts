import { statSync } from "node:fs";
import { Counter, collectDefaultMetrics, Gauge, Histogram, Registry } from "prom-client";
import { createDriveMetrics, type DriveMetrics } from "./google/metrics.js";
import { createLidarrMetrics, type LidarrMetrics } from "./lidarr/metrics.js";

export interface MetricsOptions {
  version: string;
  dbPath: string;
}

export interface YoutubeStats {
  backend: string;
  /** 1 ok, 0 blocked. */
  up: 0 | 1;
  blockedSeconds: number;
  queue: { queued: number; leased: number; failed: number };
  ytdlpVersion: string | null;
  workers: { online: number; stale: number; revoked: number; lastSeenSeconds: number | null };
}

export interface Metrics {
  registry: Registry;
  httpRequestDuration: Histogram<"method" | "route" | "status">;
  s3Requests: Counter<"client" | "op" | "outcome">;
  s3ReadOnly: Gauge;
  backupLastSuccessTimestamp: Gauge;
  backupLastSizeBytes: Gauge;
  backupFailures: Counter<"kind">;
  backupLastVerifyOk: Gauge;
  backupLastVerifyTimestamp: Gauge;
  backupDurationSeconds: Histogram;
  backupShrinkTotal: Counter<"table">;
  /** Unhandled promise rejections and uncaught exceptions caught by the process handlers. */
  processErrors: Counter<"kind">;
  dbSizeBytes: Gauge;
  authLogins: Counter<"outcome">;
  authRateLimited: Counter<"scope">;
  sessionsActive: Gauge;
  housekeepingFailures: Counter;
  scanRuns: Counter<"library" | "outcome">;
  scanDuration: Histogram<"library">;
  scanRunning: Gauge;
  scanLastSuccess: Gauge<"library">;
  scanObjectsListed: Gauge<"library">;
  scanFiles: Counter<"outcome">;
  scanRelinked: Counter;
  scanPurgeHeld: Counter;
  probeDuration: Histogram<"tool">;
  streamUrlsIssued: Counter;
  downloadsActive: Gauge;
  downloadBytes: Counter;
  /** Bytes served to clients by source (no user labels, ever). */
  servedBytes: Counter<"source">;
  progressWrites: Counter<"result">;
  musicbrainzRequests: Counter<"host" | "outcome">;
  musicbrainzAlbums: Counter<"result">;
  musicbrainzGenres: Counter<"source">;
  playsTotal: Counter;
  /** Snippet sharing: links created, plays of public clips, clip builds by result. */
  sharesCreated: Counter;
  sharePlays: Counter;
  shareClipBuilds: Counter<"result">;
  /** Phase 8: likes and unlikes (`sb_like_writes_total{op}`). */
  likeWrites: Counter<"op">;
  /** Phase 8: seconds one smart-playlist evaluation took. */
  smartEvalSeconds: Histogram;
  radioRequests: Counter<"seed">;
  radioSeconds: Histogram;
  radioCandidates: Histogram;
  /** Client error reports accepted, by kind (`sb_client_errors_total`). */
  clientErrors: Counter<"kind">;
  /** Phase 9a: OAuth for MCP (`sb_oauth_*`); no label ever holds a client, user or token. */
  oauth: {
    registrations: Counter<"kind">;
    grants: Counter<"result">;
    tokens: Counter<"grant_type">;
    refreshReuse: Counter;
  };
  /** Phase 9b: MCP tool calls (`soundbucket_mcp_*`); labels are the tool name and the outcome only. */
  mcp: {
    toolCalls: Counter<"tool" | "result">;
    toolDuration: Histogram<"tool">;
  };
  /** Phase 5 upload metrics (own registry, no label ever holds a name, key, bucket or user). */
  uploads: {
    sessions: Counter<"outcome">;
    files: Counter<"outcome">;
    parts: Counter<"outcome">;
    bytes: Counter;
    partsActive: Gauge;
    commitDuration: Histogram;
    quotaRefusals: Counter<"when">;
    janitor: Counter<"result">;
    userLibrariesCreated: Counter;
    deletes: Counter;
  };
  /** Phase 6: Google Drive (`sb_drive_*`). */
  drive: DriveMetrics;
  /** Phase 7: Lidarr (`sb_lidarr_*`, `sb_music_requests`). */
  lidarr: LidarrMetrics;
  /** Register how `sb_upload_sessions_open` and `sb_uploaded_bytes` are read at scrape time. */
  setUploadStats(fn: () => { open: number; bytes: number }): void;
  podcastPolls: Counter<"outcome">;
  podcastPollDuration: Histogram;
  podcastFeedElements: Histogram;
  podcastFeedParseSeconds: Histogram;
  podcastGuidChurn: Counter;
  podcastNewEpisodes: Counter;
  podcastFetch: Counter<"purpose" | "outcome">;
  podcastFetchBytes: Counter<"purpose">;
  podcastSsrfBlocked: Counter<"stage">;
  podcastPreserve: Counter<"outcome">;
  podcastRetentionDeleted: Counter;
  podcastSearch: Counter<"outcome">;
  episodeStreams: Counter<"source">;
  /** Skip segments: SponsorBlock lookups and member reports (labels are fixed enums only). */
  sponsorblockLookups: Counter<"outcome">;
  skipReports: Counter<"kind">;
  /** YouTube sources (labels are fixed enums only: no title, URL, host, video id or user). */
  youtubeJobs: Counter<"backend" | "outcome">;
  youtubeJobDuration: Histogram<"backend">;
  youtubeFetchBytes: Counter<"backend">;
  youtubeYtdlpUpdates: Counter<"outcome">;
  youtubeSourcePolls: Counter<"outcome">;
  /** Register how the `sb_youtube_*` gauges are read at scrape time. */
  setYoutubeStats(fn: () => YoutubeStats): void;
  /** Register how `sb_skip_segments{source}` is read at scrape time. */
  setSkipStats(fn: () => { source: string; n: number }[]): void;
  /** Register how the `sb_podcast_*` gauges are read at scrape time. */
  setPodcastStats(fn: () => PodcastStats): void;
  /** Register how `sb_tracks`, `sb_musicbrainz_pending` and `sb_playlists` are read at scrape time. */
  setMusicStats(fn: () => MusicStats): void;
  /** Register how `sb_sessions_active` is read (from the DB) at scrape time. */
  setSessionCounter(fn: () => number): void;
  /** Register how `sb_items` and `sb_files_missing` are read (from the DB) at scrape time. */
  setLibraryStats(fn: () => LibraryStat[]): void;
}

export interface MusicStats {
  tracks: { library: string; tracks: number }[];
  pending: number;
  playlists: number;
  /** Phase 8 (optional so older callers still type-check). */
  smartPlaylists?: number;
  likes?: number;
}

export interface PodcastStats {
  feeds: { status: string; n: number }[];
  episodes: number;
  preservePending: number;
  audioCacheBytes: number;
}

export interface LibraryStat {
  library: string;
  kind: string;
  items: number;
  missingFiles: number;
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/**
 * Several gauges read the same stats provider (full-table counts). prom-client runs every
 * `collect()` of a scrape in one synchronous pass, so keep the result until the next event-loop
 * turn: one scrape runs each provider once, and the next scrape sees fresh numbers. A throw is
 * not cached.
 */
export function perScrape<T>(fn: () => T): () => T {
  let cached: { v: T } | undefined;
  return () => {
    if (!cached) {
      cached = { v: fn() };
      setImmediate(() => {
        cached = undefined;
      });
    }
    return cached.v;
  };
}

export function createMetrics({ version, dbPath }: MetricsOptions): Metrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  new Gauge({
    name: "sb_build_info",
    help: "Build information (value is always 1)",
    labelNames: ["version", "node"],
    registers: [registry],
  }).set({ version, node: process.version }, 1);

  const httpRequestDuration = new Histogram({
    name: "sb_http_request_duration_seconds",
    help: "HTTP request duration in seconds",
    labelNames: ["method", "route", "status"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const s3Requests = new Counter({
    name: "sb_s3_requests_total",
    help: "S3 requests by client, operation and outcome",
    labelNames: ["client", "op", "outcome"],
    registers: [registry],
  });
  const s3ReadOnly = new Gauge({
    name: "sb_s3_read_only",
    help: "1 if the media bucket is in read-only mode",
    registers: [registry],
  });
  const backupLastSuccessTimestamp = new Gauge({
    name: "sb_backup_last_success_timestamp_seconds",
    help: "Unix time of the last successful backup",
    registers: [registry],
  });
  const backupLastSizeBytes = new Gauge({
    name: "sb_backup_last_size_bytes",
    help: "Size in bytes of the last successful backup",
    registers: [registry],
  });
  const backupFailures = new Counter({
    name: "sb_backup_failures_total",
    help: "Backup subsystem failures by kind",
    labelNames: ["kind"],
    registers: [registry],
  });
  const backupLastVerifyOk = new Gauge({
    name: "sb_backup_last_verify_ok",
    help: "1 if the last backup verification succeeded, else 0",
    registers: [registry],
  });
  const backupLastVerifyTimestamp = new Gauge({
    name: "sb_backup_last_verify_timestamp_seconds",
    help: "Unix time of the last backup verification",
    registers: [registry],
  });
  const backupDurationSeconds = new Histogram({
    name: "sb_backup_duration_seconds",
    help: "Wall time of one backup (copy, check, compress, upload)",
    buckets: [1, 5, 15, 30, 60, 120, 300, 900],
    registers: [registry],
  });
  const backupShrinkTotal = new Counter({
    name: "sb_backup_shrink_total",
    help: "Backups where a watched table shrank sharply since the previous backup (pruning was skipped)",
    labelNames: ["table"],
    registers: [registry],
  });
  const processErrors = new Counter({
    name: "sb_process_errors_total",
    help: "Unhandled promise rejections and uncaught exceptions (kind: rejection | exception)",
    labelNames: ["kind"],
    registers: [registry],
  });
  const dbSizeBytes = new Gauge({
    name: "sb_db_size_bytes",
    help: "Size of the SQLite database including WAL",
    registers: [registry],
    collect() {
      this.set(sizeOf(dbPath) + sizeOf(`${dbPath}-wal`));
    },
  });

  const authLogins = new Counter({
    name: "sb_auth_logins_total",
    help: "Login attempts by outcome (ok, invalid_credentials, mfa_required, mfa_failed, rate_limited, ...)",
    labelNames: ["outcome"],
    registers: [registry],
  });
  const authRateLimited = new Counter({
    name: "sb_auth_rate_limited_total",
    help: "Requests refused by an auth rate limiter, by scope",
    labelNames: ["scope"],
    registers: [registry],
  });
  const housekeepingFailures = new Counter({
    name: "sb_housekeeping_failures_total",
    help: "Failed runs of the daily auth housekeeping job",
    registers: [registry],
  });
  let sessionCounter: (() => number) | undefined;
  const sessionsActive = new Gauge({
    name: "sb_sessions_active",
    help: "Live (not revoked, not expired) sessions",
    registers: [registry],
    collect() {
      if (!sessionCounter) return;
      try {
        this.set(sessionCounter());
      } catch {
        // A scrape must not fail because the database is busy.
      }
    },
  });

  const scanRuns = new Counter({
    name: "sb_scan_runs_total",
    help: "Library scans by outcome (ok, failed)",
    labelNames: ["library", "outcome"],
    registers: [registry],
  });
  const scanDuration = new Histogram({
    name: "sb_scan_duration_seconds",
    help: "Library scan duration in seconds",
    labelNames: ["library"],
    buckets: [1, 5, 15, 60, 180, 600, 1800],
    registers: [registry],
  });
  const scanRunning = new Gauge({
    name: "sb_scan_running",
    help: "1 while a library scan is running",
    registers: [registry],
  });
  const scanLastSuccess = new Gauge({
    name: "sb_scan_last_success_timestamp_seconds",
    help: "Unix time of the last successful scan of a library",
    labelNames: ["library"],
    registers: [registry],
  });
  const scanObjectsListed = new Gauge({
    name: "sb_scan_objects_listed",
    help: "Objects listed by the last scan of a library",
    labelNames: ["library"],
    registers: [registry],
  });
  const scanFiles = new Counter({
    name: "sb_scan_files_total",
    help: "Files seen by scans, by outcome (new, changed, unchanged, missing, probe_failed, purged, relinked_file)",
    labelNames: ["outcome"],
    registers: [registry],
  });
  const scanRelinked = new Counter({
    name: "sb_scan_relinked_total",
    help: "Books re-linked to their old item after a rename or move",
    registers: [registry],
  });
  const scanPurgeHeld = new Counter({
    name: "sb_scan_purge_held_total",
    help: "Scan runs whose missing files were held back from purging because they were a large share of the library",
    registers: [registry],
  });
  const probeDuration = new Histogram({
    name: "sb_probe_duration_seconds",
    help: "ffprobe / ffmpeg run time in seconds",
    labelNames: ["tool"],
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 60],
    registers: [registry],
  });
  const streamUrlsIssued = new Counter({
    name: "sb_stream_urls_issued_total",
    help: "Presigned stream URLs issued to clients",
    registers: [registry],
  });
  const downloadsActive = new Gauge({
    name: "sb_downloads_active",
    help: "Download proxy streams in progress",
    registers: [registry],
  });
  const downloadBytes = new Counter({
    name: "sb_download_bytes_total",
    help: "Bytes sent by the download proxy",
    registers: [registry],
  });
  const servedBytes = new Counter({
    name: "sb_served_bytes_total",
    help: "Bytes served to clients, by source (stream_proxied, download, podcast_proxy, stream_estimated); estimated is derived from listening time",
    labelNames: ["source"],
    registers: [registry],
  });
  const progressWrites = new Counter({
    name: "sb_progress_writes_total",
    help: "Progress writes by result (applied, stale)",
    labelNames: ["result"],
    registers: [registry],
  });
  let libraryStats: (() => LibraryStat[]) | undefined;
  new Gauge({
    name: "sb_items",
    help: "Visible items per library and kind",
    labelNames: ["library", "kind"],
    registers: [registry],
    collect() {
      this.reset();
      if (!libraryStats) return;
      try {
        for (const l of libraryStats()) this.set({ library: l.library, kind: l.kind }, l.items);
      } catch {
        // A scrape must not fail because the database is busy.
      }
    },
  });
  new Gauge({
    name: "sb_files_missing",
    help: "File rows with missing_since set, per library",
    labelNames: ["library"],
    registers: [registry],
    collect() {
      this.reset();
      if (!libraryStats) return;
      try {
        for (const l of libraryStats()) this.set({ library: l.library }, l.missingFiles);
      } catch {
        // see above
      }
    },
  });

  const musicbrainzRequests = new Counter({
    name: "sb_musicbrainz_requests_total",
    help: "Requests to MusicBrainz and the Cover Art Archive by host and outcome",
    labelNames: ["host", "outcome"],
    registers: [registry],
  });
  const musicbrainzAlbums = new Counter({
    name: "sb_musicbrainz_albums_total",
    help: "Albums handled by the enrichment pass by result (matched, nomatch, error)",
    labelNames: ["result"],
    registers: [registry],
  });
  const musicbrainzGenres = new Counter({
    name: "sb_musicbrainz_genres_total",
    help: "MusicBrainz genre lookups by source (release_group, artist, none, error)",
    labelNames: ["source"],
    registers: [registry],
  });
  const playsTotal = new Counter({
    name: "sb_plays_total",
    help: "Track plays recorded (replays are not counted)",
    registers: [registry],
  });
  const sharesCreated = new Counter({
    name: "sb_shares_created_total",
    help: "Snippet share links created",
    registers: [registry],
  });
  const sharePlays = new Counter({
    name: "sb_share_plays_total",
    help: "Plays of shared clips (a request from byte 0, once per token and address per 10 minutes)",
    registers: [registry],
  });
  const shareClipBuilds = new Counter({
    name: "sb_share_clip_builds_total",
    help: "Shared clip builds by result (ok, source_unavailable, unsupported_audio, too_large, build_failed, busy)",
    labelNames: ["result"],
    registers: [registry],
  });
  const likeWrites = new Counter({
    name: "sb_like_writes_total",
    help: "Like writes by operation (like, unlike)",
    labelNames: ["op"],
    registers: [registry],
  });
  const smartEvalSeconds = new Histogram({
    name: "sb_smart_playlist_eval_seconds",
    help: "Seconds to evaluate one smart playlist",
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.5, 1, 2],
    registers: [registry],
  });
  const radioRequests = new Counter({
    name: "sb_radio_requests_total",
    help: "Radio batches served by seed type",
    labelNames: ["seed"],
    registers: [registry],
  });
  const radioSeconds = new Histogram({
    name: "sb_radio_seconds",
    help: "Seconds to build one radio batch",
    buckets: [0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2],
    registers: [registry],
  });
  const radioCandidates = new Histogram({
    name: "sb_radio_candidates",
    help: "Candidates scored per radio batch",
    buckets: [10, 50, 100, 250, 500, 1000, 2000],
    registers: [registry],
  });
  new Gauge({
    name: "sb_likes",
    help: "Liked-song rows",
    registers: [registry],
    collect() {
      if (!musicStats) return;
      try {
        this.set(musicStats().likes ?? 0);
      } catch {
        // see above
      }
    },
  });
  new Gauge({
    name: "sb_playlists_by_kind",
    help: "Playlists by kind (manual, smart)",
    labelNames: ["kind"],
    registers: [registry],
    collect() {
      if (!musicStats) return;
      try {
        const s = musicStats();
        const smart = s.smartPlaylists ?? 0;
        this.set({ kind: "manual" }, Math.max(0, s.playlists - smart));
        this.set({ kind: "smart" }, smart);
      } catch {
        // see above
      }
    },
  });
  const clientErrors = new Counter({
    name: "sb_client_errors_total",
    help: "Client error reports accepted, by kind (error, unhandledrejection, download, playback, serviceworker)",
    labelNames: ["kind"],
    registers: [registry],
  });
  const oauth = {
    registrations: new Counter({
      name: "sb_oauth_registrations_total",
      help: "OAuth client registrations, by kind (dcr, cimd)",
      labelNames: ["kind"],
      registers: [registry],
    }),
    grants: new Counter({
      name: "sb_oauth_grants_total",
      help: "Consent decisions, by result (approved, denied)",
      labelNames: ["result"],
      registers: [registry],
    }),
    tokens: new Counter({
      name: "sb_oauth_tokens_issued_total",
      help: "Token endpoint successes, by grant type",
      labelNames: ["grant_type"],
      registers: [registry],
    }),
    refreshReuse: new Counter({
      name: "sb_oauth_refresh_reuse_total",
      help: "Reuses of a rotated refresh token or authorization code (the grant or family was revoked)",
      registers: [registry],
    }),
  };
  const mcp = {
    toolCalls: new Counter({
      name: "soundbucket_mcp_tool_calls_total",
      help: "MCP tool calls, by tool and result (ok, error, rate_limited, scope, invalid)",
      labelNames: ["tool", "result"],
      registers: [registry],
    }),
    toolDuration: new Histogram({
      name: "soundbucket_mcp_tool_duration_seconds",
      help: "MCP tool call duration, by tool",
      labelNames: ["tool"],
      buckets: [0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [registry],
    }),
  };
  let uploadStats: (() => { open: number; bytes: number }) | undefined;
  new Gauge({
    name: "sb_upload_sessions_open",
    help: "Upload sessions that are open or completing",
    registers: [registry],
    collect() {
      this.set(uploadStats?.().open ?? 0);
    },
  });
  new Gauge({
    name: "sb_uploaded_bytes",
    help: "Live bytes in the upload ledger across users",
    registers: [registry],
    collect() {
      this.set(uploadStats?.().bytes ?? 0);
    },
  });
  const uploads = {
    sessions: new Counter({
      name: "sb_uploads_total",
      help: "Upload sessions ended, by outcome",
      labelNames: ["outcome"],
      registers: [registry],
    }),
    files: new Counter({
      name: "sb_upload_files_total",
      help: "Upload files ended: committed or a reject code",
      labelNames: ["outcome"],
      registers: [registry],
    }),
    parts: new Counter({
      name: "sb_upload_parts_total",
      help: "Upload part PUTs by outcome",
      labelNames: ["outcome"],
      registers: [registry],
    }),
    bytes: new Counter({
      name: "sb_upload_bytes_total",
      help: "Bytes accepted through part PUTs",
      registers: [registry],
    }),
    partsActive: new Gauge({
      name: "sb_upload_parts_active",
      help: "In-flight part PUTs",
      registers: [registry],
    }),
    commitDuration: new Histogram({
      name: "sb_upload_commit_duration_seconds",
      help: "Per file, probe through staging delete",
      buckets: [0.1, 0.5, 1, 2, 5, 15, 60, 300, 900],
      registers: [registry],
    }),
    quotaRefusals: new Counter({
      name: "sb_upload_quota_refusals_total",
      help: "Quota refusals by stage",
      labelNames: ["when"],
      registers: [registry],
    }),
    janitor: new Counter({
      name: "sb_upload_janitor_total",
      help: "Janitor results",
      labelNames: ["result"],
      registers: [registry],
    }),
    userLibrariesCreated: new Counter({
      name: "sb_user_libraries_created_total",
      help: "Libraries created by users",
      registers: [registry],
    }),
    deletes: new Counter({
      name: "sb_uploaded_deletes_total",
      help: "Uploaded objects deleted through SoundBucket",
      registers: [registry],
    }),
  };
  let musicStats: (() => MusicStats) | undefined;
  new Gauge({
    name: "sb_tracks",
    help: "Visible tracks per library",
    labelNames: ["library"],
    registers: [registry],
    collect() {
      this.reset();
      if (!musicStats) return;
      try {
        for (const l of musicStats().tracks) this.set({ library: l.library }, l.tracks);
      } catch {
        // A scrape must not fail because the database is busy.
      }
    },
  });
  new Gauge({
    name: "sb_musicbrainz_pending",
    help: "Albums waiting for MusicBrainz enrichment",
    registers: [registry],
    collect() {
      if (!musicStats) return;
      try {
        this.set(musicStats().pending);
      } catch {
        // see above
      }
    },
  });
  new Gauge({
    name: "sb_playlists",
    help: "Playlists",
    registers: [registry],
    collect() {
      if (!musicStats) return;
      try {
        this.set(musicStats().playlists);
      } catch {
        // see above
      }
    },
  });

  const podcastPolls = new Counter({
    name: "sb_podcast_polls_total",
    help: "Podcast feed polls by outcome (ok, not_modified, error, blocked, gone)",
    labelNames: ["outcome"],
    registers: [registry],
  });
  const podcastPollDuration = new Histogram({
    name: "sb_podcast_poll_duration_seconds",
    help: "Duration of polling one podcast feed",
    buckets: [0.05, 0.25, 1, 2.5, 5, 15, 30],
    registers: [registry],
  });
  const podcastFeedElements = new Histogram({
    name: "sb_podcast_feed_elements",
    help: "XML elements in a parsed podcast feed",
    buckets: [1_000, 5_000, 20_000, 50_000, 100_000, 200_000, 500_000],
    registers: [registry],
  });
  const podcastFeedParseSeconds = new Histogram({
    name: "sb_podcast_feed_parse_seconds",
    help: "Time spent parsing one podcast feed (blocks the event loop)",
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
    registers: [registry],
  });
  const podcastGuidChurn = new Counter({
    name: "sb_podcast_guid_churn_total",
    help: "Feed refreshes whose new episodes were held back because most of the feed changed at once",
    registers: [registry],
  });
  const podcastNewEpisodes = new Counter({
    name: "sb_podcast_new_episodes_total",
    help: "New podcast episodes found by polls",
    registers: [registry],
  });
  const podcastFetch = new Counter({
    name: "sb_podcast_fetch_total",
    help: "Outbound podcast fetches by purpose and outcome",
    labelNames: ["purpose", "outcome"],
    registers: [registry],
  });
  const podcastFetchBytes = new Counter({
    name: "sb_podcast_fetch_bytes_total",
    help: "Body bytes read from publishers, by purpose",
    labelNames: ["purpose"],
    registers: [registry],
  });
  const podcastSsrfBlocked = new Counter({
    name: "sb_podcast_ssrf_blocked_total",
    help: "Outbound podcast requests refused by the SSRF policy, by stage (a spike is worth an alert)",
    labelNames: ["stage"],
    registers: [registry],
  });
  const podcastPreserve = new Counter({
    name: "sb_podcast_preserve_total",
    help: "Preserve attempts by outcome",
    labelNames: ["outcome"],
    registers: [registry],
  });
  const podcastRetentionDeleted = new Counter({
    name: "sb_podcast_retention_deleted_total",
    help: "Preserved copies deleted by retention",
    registers: [registry],
  });
  const podcastSearch = new Counter({
    name: "sb_podcast_search_total",
    help: "Podcast discovery searches by outcome (ok, cached, throttled, error)",
    labelNames: ["outcome"],
    registers: [registry],
  });
  const episodeStreams = new Counter({
    name: "sb_episode_streams_total",
    help: "Episode stream sources issued (presigned, direct, proxy)",
    labelNames: ["source"],
    registers: [registry],
  });
  const sponsorblockLookups = new Counter({
    name: "sb_sponsorblock_lookups_total",
    help: "SponsorBlock lookups by outcome (found, none, mismatch, error, cached)",
    labelNames: ["outcome"],
    registers: [registry],
  });
  const skipReports = new Counter({
    name: "sb_skip_reports_total",
    help: "Member flags on skip segments, by kind (off, report)",
    labelNames: ["kind"],
    registers: [registry],
  });
  const youtubeJobs = new Counter({
    name: "sb_youtube_jobs_total",
    help: "YouTube fetch jobs by backend and outcome",
    labelNames: ["backend", "outcome"],
    registers: [registry],
  });
  const youtubeJobDuration = new Histogram({
    name: "sb_youtube_job_duration_seconds",
    help: "Duration of one YouTube audio fetch",
    labelNames: ["backend"],
    buckets: [5, 15, 30, 60, 120, 300, 900, 1800, 3600],
    registers: [registry],
  });
  const youtubeFetchBytes = new Counter({
    name: "sb_youtube_fetch_bytes_total",
    help: "Bytes fetched from YouTube by backend",
    labelNames: ["backend"],
    registers: [registry],
  });
  const youtubeYtdlpUpdates = new Counter({
    name: "sb_youtube_ytdlp_update_total",
    help: "yt-dlp updates by outcome (ok, failed, rolled_back, unchanged)",
    labelNames: ["outcome"],
    registers: [registry],
  });
  const youtubeSourcePolls = new Counter({
    name: "sb_youtube_source_polls_total",
    help: "YouTube source listings by outcome",
    labelNames: ["outcome"],
    registers: [registry],
  });
  let youtubeStats: (() => YoutubeStats) | undefined;
  const readYoutube = (): YoutubeStats | undefined => {
    try {
      return youtubeStats?.();
    } catch {
      return undefined; // A scrape must not fail because the database is busy.
    }
  };
  new Gauge({
    name: "sb_youtube_backend_up",
    help: "1 when the YouTube backend is usable, 0 when blocked",
    labelNames: ["backend"],
    registers: [registry],
    collect() {
      this.reset();
      const s = readYoutube();
      if (s) this.set({ backend: s.backend }, s.up);
    },
  });
  new Gauge({
    name: "sb_youtube_blocked_seconds",
    help: "Seconds until the blocked YouTube backend is tried again (0 when ok)",
    labelNames: ["backend"],
    registers: [registry],
    collect() {
      this.reset();
      const s = readYoutube();
      if (s) this.set({ backend: s.backend }, s.blockedSeconds);
    },
  });
  new Gauge({
    name: "sb_youtube_queue_depth",
    help: "YouTube fetch jobs by state",
    labelNames: ["state"],
    registers: [registry],
    collect() {
      this.reset();
      const s = readYoutube();
      for (const state of ["queued", "leased", "failed"] as const) {
        this.set({ state }, s?.queue[state] ?? 0);
      }
    },
  });
  new Gauge({
    name: "sb_youtube_ytdlp_info",
    help: "The yt-dlp version in use (always 1)",
    labelNames: ["version"],
    registers: [registry],
    collect() {
      this.reset();
      const s = readYoutube();
      if (s?.ytdlpVersion) this.set({ version: s.ytdlpVersion }, 1);
    },
  });
  new Gauge({
    name: "sb_youtube_workers",
    help: "Remote fetch workers by status (online, stale, revoked)",
    labelNames: ["status"],
    registers: [registry],
    collect() {
      this.reset();
      const w = readYoutube()?.workers;
      if (!w) return;
      this.set({ status: "online" }, w.online);
      this.set({ status: "stale" }, w.stale);
      this.set({ status: "revoked" }, w.revoked);
    },
  });
  new Gauge({
    name: "sb_youtube_worker_last_seen_seconds",
    help: "Seconds since the freshest fetch worker was seen (absent when none has been)",
    registers: [registry],
    collect() {
      this.reset();
      const v = readYoutube()?.workers.lastSeenSeconds;
      if (v !== null && v !== undefined) this.set(v);
    },
  });
  let skipStats: (() => { source: string; n: number }[]) | undefined;
  new Gauge({
    name: "sb_skip_segments",
    help: "Active skip segments by source",
    labelNames: ["source"],
    registers: [registry],
    collect() {
      this.reset();
      for (const source of ["sponsorblock", "ai"]) this.set({ source }, 0);
      try {
        for (const r of skipStats?.() ?? []) this.set({ source: r.source }, r.n);
      } catch {
        // A scrape must not fail because the database is busy.
      }
    },
  });
  let podcastStats: (() => PodcastStats) | undefined;
  const readPodcast = <T>(fn: (s: PodcastStats) => T): T | undefined => {
    if (!podcastStats) return undefined;
    try {
      return fn(podcastStats());
    } catch {
      return undefined; // A scrape must not fail because the database is busy.
    }
  };
  new Gauge({
    name: "sb_podcast_feeds",
    help: "Podcast feeds by status",
    labelNames: ["status"],
    registers: [registry],
    collect() {
      this.reset();
      const rows = readPodcast((s) => s.feeds) ?? [];
      for (const status of ["ok", "error", "gone", "pending"]) this.set({ status }, 0);
      for (const r of rows) this.set({ status: r.status }, r.n);
    },
  });
  new Gauge({
    name: "sb_podcast_episodes",
    help: "Podcast episodes known",
    registers: [registry],
    collect() {
      this.set(readPodcast((s) => s.episodes) ?? 0);
    },
  });
  new Gauge({
    name: "sb_podcast_preserve_pending",
    help: "Episodes queued or running for preserve",
    registers: [registry],
    collect() {
      this.set(readPodcast((s) => s.preservePending) ?? 0);
    },
  });
  new Gauge({
    name: "sb_podcast_audio_cache_bytes",
    help: "Size of the podcast audio-extraction cache",
    registers: [registry],
    collect() {
      this.set(readPodcast((s) => s.audioCacheBytes) ?? 0);
    },
  });

  return {
    registry,
    processErrors,
    drive: createDriveMetrics(registry),
    lidarr: createLidarrMetrics(registry),
    podcastPolls,
    podcastPollDuration,
    podcastFeedElements,
    podcastFeedParseSeconds,
    podcastGuidChurn,
    podcastNewEpisodes,
    podcastFetch,
    podcastFetchBytes,
    podcastSsrfBlocked,
    podcastPreserve,
    podcastRetentionDeleted,
    podcastSearch,
    episodeStreams,
    sponsorblockLookups,
    skipReports,
    youtubeJobs,
    youtubeJobDuration,
    youtubeFetchBytes,
    youtubeYtdlpUpdates,
    youtubeSourcePolls,
    setYoutubeStats(fn) {
      youtubeStats = perScrape(fn);
    },
    setSkipStats(fn) {
      skipStats = fn;
    },
    setPodcastStats(fn) {
      podcastStats = perScrape(fn);
    },
    musicbrainzRequests,
    musicbrainzAlbums,
    musicbrainzGenres,
    playsTotal,
    sharesCreated,
    sharePlays,
    shareClipBuilds,
    likeWrites,
    smartEvalSeconds,
    radioRequests,
    radioSeconds,
    radioCandidates,
    clientErrors,
    oauth,
    mcp,
    uploads,
    setUploadStats(fn) {
      uploadStats = perScrape(fn);
    },
    setMusicStats(fn) {
      musicStats = perScrape(fn);
    },
    scanRuns,
    scanDuration,
    scanRunning,
    scanLastSuccess,
    scanObjectsListed,
    scanFiles,
    scanRelinked,
    scanPurgeHeld,
    probeDuration,
    streamUrlsIssued,
    downloadsActive,
    downloadBytes,
    servedBytes,
    progressWrites,
    setLibraryStats(fn) {
      libraryStats = perScrape(fn);
    },
    httpRequestDuration,
    s3Requests,
    s3ReadOnly,
    backupLastSuccessTimestamp,
    backupLastSizeBytes,
    backupFailures,
    backupLastVerifyOk,
    backupLastVerifyTimestamp,
    backupDurationSeconds,
    backupShrinkTotal,
    dbSizeBytes,
    authLogins,
    authRateLimited,
    sessionsActive,
    housekeepingFailures,
    setSessionCounter(fn) {
      sessionCounter = fn;
    },
  };
}
