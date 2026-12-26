import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { Cron } from "croner";
import { sql } from "drizzle-orm";
import { type AuthServices, createAuthServices } from "./auth/services.js";
import { preMigrationSnapshot, writeLocalSnapshot } from "./backup/premigrate.js";
import { restoreBackup } from "./backup/restore.js";
import { BackupService, seedBackupMetrics } from "./backup/service.js";
import type { BackupStore } from "./backup/store.js";
import { type Config, loadConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { assertSchemaNotNewer, migrate } from "./db/migrate.js";
import { isScannable } from "./db/schema.js";
import { attachDriveRuntime, createDrive, type DriveOptions } from "./drive/index.js";
import { parseLibraryConfig } from "./drive/lib-config.js";
import { CombinedRegistry, type DriveRuntime } from "./drive/runtime.js";
import { createReadiness } from "./http/checks.js";
import { type AppServer, buildServer } from "./http/server.js";
import { createItemsService } from "./items/service.js";
import { Scheduler } from "./jobs/scheduler.js";
import { emptyDir, removeQuietly } from "./lib/files.js";
import { acquireLock, type Lock, lockPath } from "./lib/lock.js";
import { createLogger, type Logger } from "./lib/logger.js";
import { ConsecutiveFailures, MinIntervalLimiter } from "./lib/ratelimit-min-interval.js";
import { getVersion } from "./lib/version.js";
import { createLidarrClient } from "./lidarr/client.js";
import { createCoverFetcher } from "./lidarr/covers.js";
import { LidarrPoller } from "./lidarr/poller.js";
import { LidarrService } from "./lidarr/service.js";
import { createMetrics, type Metrics } from "./metrics.js";
import { createPersonalMusic } from "./music/personal.js";
import { createPlaylistService } from "./music/playlists.js";
import { createPlaysService } from "./music/plays.js";
import { systemRandom } from "./music/rng.js";
import { createMusicService } from "./music/service.js";
import { DownloadLimiter } from "./playback/limiter.js";
import { createPodcasts } from "./podcasts/index.js";
import { createProgressService } from "./progress/service.js";
import { createStorage } from "./runtime.js";
import { createAudnexus } from "./scan/audnexus.js";
import { MbHttp, MusicBrainzEnricher } from "./scan/musicbrainz.js";
import { probeUrl } from "./scan/probe.js";
import { LibraryScanner } from "./scan/scanner.js";
import { ScanService } from "./scan/service.js";
import { MusicScanner } from "./scan/strategy-music.js";
import { createSermonsService } from "./sermons/service.js";
import { createShares } from "./shares/service.js";
import { shareStoreFor } from "./shares/store.js";
import { s3LibraryPrefixes } from "./storage/write-scope.js";
import { createUploads, type UploadsService } from "./uploads/index.js";
import { prefixReserved, stagingOverlaps } from "./uploads/sessions.js";
import { UsageEstimator } from "./usage/estimate.js";
import { UsageService } from "./usage/service.js";

export interface FfprobeStatus {
  ok: boolean;
  detail: string;
}

export function probeFfprobe(): Promise<FfprobeStatus> {
  return new Promise((resolve) => {
    execFile("ffprobe", ["-version"], { timeout: 5000 }, (err, stdout) => {
      if (err) resolve({ ok: false, detail: `ffprobe not usable: ${err.message}` });
      else resolve({ ok: true, detail: stdout.split("\n")[0] ?? "ffprobe ok" });
    });
  });
}

export interface StartOptions {
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  /** Override the ffprobe probe (tests). */
  probe?: () => Promise<FfprobeStatus>;
  catchUpDelayMs?: number;
  /** Overrides `SB_SHUTDOWN_DEADLINE_MS`, the total time shutdown may take (tests). */
  shutdownTimeoutMs?: number;
  /** Override the configured backup store (tests). */
  backupStore?: BackupStore;
  /** Epoch-ms clock for sessions, TOTP and rate limits (tests). */
  authClock?: () => number;
  /** Phase 5 test hooks: simulate a crash at a named commit point, shorten the stall timeout. */
  uploadsFault?: (point: string) => void | Promise<void>;
  uploadsStallMs?: number;
  /** Phase 6 test hooks: the fake Drive's endpoints and transport (never set in production). */
  drive?: Pick<DriveOptions, "endpoints" | "resolver" | "transport" | "fetch" | "sleep" | "random">;
  /** Test hook: base delay between retries of a failed library-purge batch. */
  purgeRetryDelayMs?: number;
  /** Phase 7 test hooks (never set in production). */
  lidarr?: {
    fetch?: typeof fetch;
    now?: () => number;
    coverFetcher?: ReturnType<typeof createCoverFetcher>;
  };
}

export interface RunningApp {
  config: Config;
  logger: Logger;
  server: AppServer;
  address: string;
  backup: BackupService;
  auth: AuthServices;
  scans: ScanService;
  uploads: UploadsService;
  usage: UsageService;
  metrics: Metrics;
  /** Phase 7: null when Lidarr is not configured. */
  lidarr: LidarrService | null;
  stop(): Promise<void>;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Deleting a library an admin created also drops every member's progress, bookmarks, likes and
 * playlist entries for it (play history stays), and a re-added library gets new ids. Take a local
 * snapshot first so a mistaken delete can be undone from it; if the snapshot fails, the delete is
 * refused. Wraps every caller (admin and owner routes, purge, Drive).
 */
export function guardLibraryDelete(
  auth: Pick<AuthServices, "libraries">,
  snapshot: (label: string) => string,
): void {
  const libs = auth.libraries;
  const remove = libs.delete.bind(libs);
  libs.delete = (id: string) => {
    const lib = libs.get(id);
    if (lib && lib.ownerUserId === null) {
      try {
        snapshot("pre-library-delete");
      } catch (err) {
        throw new Error(
          `refusing to delete library ${id}: pre-delete snapshot failed: ${errMsg(err)}`,
        );
      }
    }
    return remove(id);
  };
}

/** Full startup sequence for `serve`. Throws (after cleaning up) if any step fails. */
export async function startApp(opts: StartOptions = {}): Promise<RunningApp> {
  const config = loadConfig(opts.env ?? process.env);
  const logger = opts.logger ?? createLogger({ level: config.logLevel, pretty: config.logPretty });
  const version = getVersion(opts.env ?? process.env);
  for (const w of config.warnings) logger.warn(w);

  mkdirSync(config.tmpDir, { recursive: true });
  const cleanups: (() => void | Promise<void>)[] = [];
  const unwind = async () => {
    for (const c of cleanups.reverse()) {
      try {
        await c();
      } catch (err) {
        logger.error({ err: errMsg(err) }, "cleanup failed");
      }
    }
  };

  // One deadline for the whole shutdown, set when it starts: it must end inside the stop grace
  // period (Compose 30 s, Kubernetes 45 s), so no step may wait on its own clock.
  const deadlineMs = opts.shutdownTimeoutMs ?? config.shutdownDeadlineMs;
  let deadlineAt = Number.POSITIVE_INFINITY;
  const remaining = () => Math.max(0, deadlineAt - Date.now());
  const sleep = (ms: number) =>
    new Promise<void>((r) => {
      if (Number.isFinite(ms)) setTimeout(r, ms).unref();
    });
  // Background work that shutdown waits for, all at once and bounded by the deadline. A little
  // time is kept back for cutting connections, the usage flush and the WAL checkpoint.
  const drains: { name: string; run: (budgetMs: number) => Promise<unknown> }[] = [];
  let drained: Promise<void> | null = null;
  const drainAll = () => {
    drained ??= (async () => {
      const budget = Math.max(0, remaining() - Math.min(5_000, deadlineMs / 5));
      const pending = new Set(drains.map((d) => d.name));
      const all = Promise.allSettled(
        drains.map(async (d) => {
          try {
            await d.run(budget);
          } catch (err) {
            logger.error({ err: errMsg(err), step: d.name }, "shutdown step failed");
          } finally {
            pending.delete(d.name);
          }
        }),
      );
      await Promise.race([all, sleep(budget)]);
      if (pending.size > 0) {
        logger.warn({ steps: [...pending] }, "shutdown deadline reached; not waiting any longer");
      }
    })();
    return drained;
  };

  try {
    const lock: Lock = acquireLock(lockPath(config.dataDir));
    cleanups.push(() => lock.release());
    // We hold the lock, so nothing else is using tmp: drop files left by an interrupted backup,
    // verify or restore (a kill mid-backup leaves a full-size snapshot behind).
    const leftovers = await emptyDir(config.tmpDir);
    await removeQuietly(`${config.dbPath}.restore-tmp`);
    if (leftovers.length > 0) logger.info({ leftovers }, "removed leftover tmp files");

    const metrics = createMetrics({ version, dbPath: config.dbPath });
    metrics.s3ReadOnly.set(config.s3.readOnly ? 1 : 0);
    // The `uploads` client's write scope and the registry's bucket allowlist read libraries from the
    // DB at call time; the DB opens after the clients exist, so they are bound late.
    let dbRef: ReturnType<typeof openDatabase>["db"] | null = null;
    const bucketOfLibrary = (name: string): boolean =>
      dbRef !== null &&
      dbRef.get(sql`SELECT 1 AS x FROM libraries WHERE bucket = ${name} LIMIT 1`) !== undefined;
    const upCfg = config.uploads;
    const storage = createStorage(config, metrics, {
      isAllowedBucket: bucketOfLibrary,
      writeScope: {
        isAllowedBucket: (b) =>
          b === config.s3.bucket || b === upCfg.userLibraryBucket || bucketOfLibrary(b),
        stagingPrefix: upCfg.stagingPrefix,
        backupScope:
          config.backup.target.kind === "s3"
            ? { bucket: config.backup.target.bucket, prefix: config.backup.target.prefix }
            : undefined,
        libraryPrefixes: (bucket) =>
          dbRef ? s3LibraryPrefixes(dbRef, config.s3.bucket, bucket) : [],
        // Purge deletes: every S3 library prefix in this bucket, podcast libraries included
        // (preserved copies), Drive libraries excluded (they have no keys in the bucket).
        allLibraryPrefixes: (bucket) =>
          dbRef
            ? dbRef
                .all<{ prefix: string }>(
                  sql`SELECT prefix FROM libraries WHERE storage_type != 'gdrive'
                      AND COALESCE(bucket, ${config.s3.bucket}) = ${bucket}`,
                )
                .map((r) => r.prefix)
            : [],
      },
      onScopeViolation: (e) =>
        logger.error({ err: e.message }, "write-scope violation: refused (this is a bug)"),
    });
    const media = storage.media;
    const backupStore = opts.backupStore ?? storage.backupStore;

    if (!existsSync(config.dbPath) && config.backup.autoRestore) {
      const available = await backupStore.list();
      if (available.length === 0) {
        logger.info(
          { store: backupStore.description },
          "auto-restore: no backups found; fresh start",
        );
      } else {
        // Any failure here aborts startup rather than silently starting empty.
        const res = await restoreBackup({
          store: backupStore,
          dbPath: config.dbPath,
          tmpDir: config.tmpDir,
          force: false,
          logger,
        });
        logger.info({ backup: res.name }, "auto-restore: database restored");
      }
    }

    const opened = openDatabase(config.dbPath);
    cleanups.push(() => {
      try {
        opened.sqlite.pragma("wal_checkpoint(TRUNCATE)");
      } finally {
        opened.close();
      }
    });
    dbRef = opened.db;
    const now = () => new Date();
    const service = new BackupService({
      sqlite: opened.sqlite,
      store: backupStore,
      logger,
      metrics,
      now,
      tmpDir: config.tmpDir,
      appVersion: version,
      retention: {
        recent: config.backup.keepRecent,
        weekly: config.backup.keepWeekly,
        monthly: config.backup.keepMonthly,
      },
    });

    // An older image on a newer database (rollback, pinned tag) would misread or rewrite rows.
    assertSchemaNotNewer(opened.sqlite, {
      allowDowngrade: config.allowSchemaDowngrade,
      warn: (msg) => logger.warn(msg),
    });
    // Runs after every later cleanup (reverse order), before the DB closes. Normally the HTTP
    // step below has already run it.
    cleanups.push(() => drainAll());
    // Refuse new backup work and let a running backup/verify finish within the budget.
    drains.push({ name: "backup", run: (ms) => service.close(ms) });
    const snapshot = preMigrationSnapshot({
      sqlite: opened.sqlite,
      dataDir: config.dataDir,
      logger,
      now,
    });
    if (snapshot && config.backup.target.kind === "s3") {
      try {
        await service.create("pre-migration");
      } catch (err) {
        logger.error({ err: errMsg(err) }, "pre-migration backup failed; local snapshot exists");
      }
    }
    migrate(opened.db);
    opened.sqlite
      .prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('instance_id', ?)")
      .run(randomUUID());
    seedBackupMetrics(opened.sqlite, metrics);

    const auth = createAuthServices({ db: opened.db, config, metrics, now: opts.authClock });
    guardLibraryDelete(auth, (label) => {
      const path = writeLocalSnapshot({
        sqlite: opened.sqlite,
        dataDir: config.dataDir,
        label,
        now,
        logger,
      });
      logger.info({ snapshotPath: path }, "wrote local snapshot before deleting a library");
      return path;
    });

    // Phase 6: Google Drive connections. Nothing leaves the process until a user connects one.
    const drive = createDrive({
      db: opened.db,
      config: config.drive,
      secrets: auth.secrets,
      metrics,
      logger,
      version,
      endpoints: config.drive.googleEndpoints,
      ...opts.drive,
    });
    if (config.drive.enabled) {
      logger.info(
        {
          modes: config.drive.modes,
          serverAppScope: config.drive.modes.includes("server") ? config.drive.appScope : null,
          redirectUri: config.drive.redirectUri,
          readOnly: config.drive.readOnly,
        },
        "Google Drive libraries are enabled",
      );
    }
    // Run-time half of Drive: node cache, block cache, limiters, probe proxy, library service.
    let driveRuntime: DriveRuntime | null = null;
    if (config.drive.enabled) {
      driveRuntime = attachDriveRuntime(drive, {
        db: opened.db,
        config: config.drive,
        dataDir: config.dataDir,
        metrics,
        logger,
        secrets: auth.secrets,
        libraries: auth.libraries,
      });
      await driveRuntime.startProbeProxy();
      const rt = driveRuntime;
      cleanups.push(() => rt.close());
    }
    const registry = new CombinedRegistry(storage.registry, driveRuntime);
    const driveJanitor = new Cron("7 * * * *", { protect: true }, () => {
      try {
        drive.janitor();
      } catch (err) {
        logger.error({ err: errMsg(err) }, "drive janitor failed");
      }
    });
    cleanups.push(() => void driveJanitor.stop());

    // Phase 2: scanning, browse, progress. Media access is read-only by construction (GetObject,
    // ListObjectsV2 and local presigning only).
    const items = createItemsService({ db: opened.db });
    const sermons = createSermonsService({ db: opened.db });
    // Per-user bandwidth for the Admin tab: flushed every 30 s and once more on shutdown, which
    // runs before the database closes (cleanups unwind in reverse).
    const usage = new UsageService({
      db: opened.db,
      now: Date.now,
      logger,
      onBytes: (source, n) => metrics.servedBytes.inc({ source }, n),
    });
    usage.start();
    cleanups.push(() => usage.close());
    const estimator = new UsageEstimator(opened.db, usage);
    const progress = createProgressService({ db: opened.db, now: Date.now, metrics, estimator });
    metrics.setLibraryStats(() => items.libraryStats());
    const scanSettings = {
      probeConcurrency: config.scan.probeConcurrency,
      probeTimeoutMs: config.scan.probeTimeoutSeconds * 1000,
      missingGraceMs: config.scan.missingGraceHours * 3_600_000,
      purgeHold: {
        percent: config.scan.purgeHoldPercent,
        minFiles: config.scan.purgeHoldMinFiles,
      },
      ffprobePath: config.scan.ffprobePath,
      ffmpegPath: config.scan.ffmpegPath,
      artDir: config.artDir,
      version,
    };
    const scanner = new LibraryScanner({
      db: opened.db,
      registry,
      settings: scanSettings,
      audnexus: config.audnexus.enabled
        ? createAudnexus({
            url: config.audnexus.url,
            region: config.audnexus.region,
            userAgent: `SoundBucket/${version}`,
          })
        : null,
      logger,
      metrics,
      now: Date.now,
    });
    const music = createMusicService({ db: opened.db });
    const playlists = createPlaylistService({
      db: opened.db,
      music,
      now: Date.now,
      limits: { maxPerUser: config.playlists.maxPerUser, maxTracks: config.playlists.maxTracks },
      rng: systemRandom,
      onSmartEval: (s) => metrics.smartEvalSeconds.observe(s),
    });
    const personal = createPersonalMusic({
      db: opened.db,
      music,
      now: Date.now,
      rng: systemRandom,
      likesMax: config.likes.max,
      metrics,
    });
    const plays = createPlaysService({
      db: opened.db,
      music,
      playlists,
      now: Date.now,
      minSeconds: config.plays.minSeconds,
      onRecorded: (userId) => {
        metrics.playsTotal.inc();
        personal.home.invalidate(userId);
      },
      estimator,
    });
    metrics.setMusicStats(() => ({
      ...music.stats(),
      likes: personal.likes.total(),
      smartPlaylists: playlists.kindCounts().smart,
    }));
    const musicScanner = new MusicScanner({
      db: opened.db,
      registry,
      settings: scanSettings,
      logger,
      metrics,
      now: Date.now,
    });
    const scans = new ScanService({
      db: opened.db,
      scanner,
      musicScanner,
      logger,
      metrics,
      now: Date.now,
    });
    // Phase 7: Lidarr album requests and pickup. Nothing is created (and nothing polls) when
    // SB_LIDARR_URL is unset.
    let lidarr: LidarrService | null = null;
    let lidarrPoller: LidarrPoller | null = null;
    if (config.lidarr.enabled) {
      const lc = config.lidarr;
      const problem = LidarrService.libraryProblem(opened.db, lc.libraryId as string);
      if (problem) throw new Error(problem);
      lidarr = new LidarrService({
        db: opened.db,
        config: lc,
        client: createLidarrClient({
          baseUrl: lc.url as string,
          apiKey: lc.apiKey as string,
          timeoutMs: lc.timeoutMs,
          qualityProfile: lc.qualityProfile,
          metadataProfile: lc.metadataProfile,
          rootFolderPath: lc.rootFolder as string,
          metrics: metrics.lidarr,
          fetch: opts.lidarr?.fetch,
        }),
        libraries: auth.libraries,
        scans,
        audit: auth.audit,
        logger,
        metrics,
        now: opts.lidarr?.now ?? Date.now,
      });
      const svc = lidarr;
      cleanups.push(svc.attach());
      metrics.lidarr.setRequestStats(() => svc.requestStats());
      lidarrPoller = new LidarrPoller({
        service: svc,
        logger,
        intervalMs: lc.pollSeconds * 1000,
      });
      logger.info(
        { url: lc.url, libraryId: lc.libraryId, webhook: svc.webhookEnabled },
        "Lidarr album requests are enabled",
      );
    }
    const lidarrCovers =
      lidarr === null
        ? null
        : (opts.lidarr?.coverFetcher ??
          createCoverFetcher({ userAgent: `SoundBucket/${version}` }));

    // Phase 5: uploads, quotas, user libraries. Every write goes through `storage.uploads`.
    const uploads = createUploads({
      db: opened.db,
      config,
      registry: storage.uploads,
      driveUploads: drive.uploads,
      auth,
      metrics,
      logger,
      now: Date.now,
      fault: opts.uploadsFault,
      stallMs: opts.uploadsStallMs,
      purgeRetryDelayMs: opts.purgeRetryDelayMs,
      scans: {
        startScoped: (lib, scope, o) => ({ runId: scans.startScoped(lib, scope, o).run.id }),
        onRunFinished: (cb) => scans.onRunFinished(cb),
      },
      probe: (url, ext) =>
        probeUrl(
          url,
          {
            ffprobePath: config.scan.ffprobePath,
            timeoutMs: config.scan.probeTimeoutSeconds * 1000,
            userAgent: `SoundBucket/${version}`,
          },
          ext,
        ),
    });
    // Staging is swept by the janitor: a library under it would lose objects. Refuse to start.
    const underStaging = auth.libraries
      .list()
      .filter((lib) => stagingOverlaps(uploads.runtime, lib))
      .map((lib) => `"${lib.name}" (${lib.prefix})`);
    if (underStaging.length > 0) {
      throw new Error(
        `SB_UPLOAD_STAGING_PREFIX (${config.uploads.stagingPrefix}) overlaps the prefix of ${underStaging.join(", ")}. ` +
          "Choose a staging prefix outside every library, or move the library, before starting.",
      );
    }
    for (const lib of auth.libraries.list()) {
      if (prefixReserved(uploads.runtime, lib)) {
        logger.warn(
          { libraryId: lib.id },
          "library prefix overlaps the upload staging area or the user-library root: uploads to it are refused until an admin fixes the prefix",
        );
      }
    }
    const requeued = uploads.recover();
    if (requeued > 0)
      logger.info({ requeued }, "re-queued upload sessions interrupted by shutdown");
    drains.push({ name: "uploads", run: () => uploads.close() });
    // Optional MusicBrainz / Cover Art Archive enrichment. With the setting off nothing is created,
    // so the code path (and any outbound request) is never reached.
    let enricher: MusicBrainzEnricher | null = null;
    if (config.musicbrainz.enabled) {
      const failures = new ConsecutiveFailures(3);
      enricher = new MusicBrainzEnricher({
        db: opened.db,
        http: new MbHttp({
          userAgent: `SoundBucket/${version} ( ${config.musicbrainz.contact} )`,
          limiter: new MinIntervalLimiter({ minMs: 1100 }),
          metrics,
          failures,
          now: Date.now,
        }),
        failures,
        urls: { musicbrainz: config.musicbrainz.url, coverart: config.musicbrainz.coverartUrl },
        batch: config.musicbrainz.batch,
        covers: {
          ffmpegPath: config.scan.ffmpegPath,
          timeoutMs: config.scan.probeTimeoutSeconds * 1000,
          artDir: config.artDir,
          userAgent: `SoundBucket/${version}`,
        },
        logger,
        metrics,
        now: Date.now,
        scanBusy: () => scans.busy(),
      });
    }
    // Phase 4: podcasts. Nothing outbound happens until a feed exists or an admin searches.
    const podcasts = createPodcasts({
      db: opened.db,
      config,
      store: media,
      // Drive podcast libraries keep their copies in the owner's Drive (DRIVE-PODCASTS-SPEC P2).
      driveStore: (libraryId) => drive.podcasts?.storeFor(libraryId) ?? null,
      secrets: auth.secrets,
      logger,
      metrics,
      version,
    });
    // Snippet sharing: clips are cut on demand into a local cache (not part of backups).
    const shares = createShares({
      db: opened.db,
      config: config.shares,
      tmpDir: config.tmpDir,
      now: Date.now,
      logger,
      metrics,
      libraries: auth.libraries,
      music,
      items,
      podcasts,
      storeFor: shareStoreFor(auth.libraries, registry),
      tools: { ffmpegPath: config.scan.ffmpegPath, ffprobePath: config.scan.ffprobePath },
      version,
    });
    drains.push({ name: "shares", run: () => shares.idle() });
    const recovered = podcasts.recoverInterrupted();
    if (recovered > 0)
      logger.info({ recovered }, "re-queued podcast copies interrupted by shutdown");
    // Let background podcast work (preserve, covers) settle, bounded, before the DB closes.
    drains.push({ name: "podcasts", run: () => podcasts.idle() });
    const interrupted = scans.recoverInterrupted();
    if (interrupted > 0)
      logger.info({ interrupted }, "marked scans interrupted by the last shutdown");
    // Stop starting queued scans and let a running one finish (bounded) before the DB closes.
    drains.push({ name: "scans", run: () => scans.close() });
    const startScans = (trigger: "schedule" | "startup") => {
      for (const lib of auth.libraries.list().sort((a, b) => a.createdAt - b.createdAt)) {
        // Drive libraries leave the 6-hourly full scan: the changes poll and the weekly run cover them.
        if (lib.storageType === "gdrive") continue;
        if (isScannable(lib.kind)) scans.start(lib, { trigger });
      }
    };
    if (driveRuntime) {
      const rt = driveRuntime;
      scans.setPrepare((lib, ctx) => rt.prepare(lib, ctx));
      const scopedScan = (libraryId: string, fileId: string) => {
        const lib = rt.libraryRow(libraryId);
        if (!lib || !rt.syncs(lib)) return; // podcast libraries are never scanned
        const path = rt.sync
          .tree(lib.id, parseLibraryConfig(lib.storageConfigJson).rootId)
          .pathOf(fileId);
        const dir = path === undefined ? "" : path.slice(0, path.lastIndexOf("/") + 1);
        if (dir) scans.startScoped(lib, [dir], { trigger: "poll" });
        else scans.start(lib, { trigger: "poll" });
      };
      rt.hooks.contentChanged = scopedScan;
      rt.hooks.accountReplaced = (lib) => {
        if (rt.syncs(lib)) scans.start(lib, { trigger: "manual", full: true });
      };
      rt.startPolling(scans);
      cleanups.push(() => rt.stopPolling());
      // The weekly safety-net full re-listing of every Drive library.
      const weekly = new Cron(config.drive.fullScanCron, { protect: true }, () => {
        for (const lib of rt.syncedLibraryRows()) {
          scans.start(lib, { trigger: "full", full: true });
        }
      });
      cleanups.push(() => void weekly.stop());
    }
    {
      // Null once a user exists (it also marks setup complete and drops any stale token).
      const token = auth.setup.issueToken();
      if (token) {
        // In the message itself: structured fields named "token" are redacted by the logger.
        logger.warn(
          `FIRST-RUN SETUP: no users exist yet. One-time setup token (shown once; a new one is made at every start until setup is done): ${token} . ` +
            "Create the first admin with POST /api/setup {token, username, password}, " +
            "or run `soundbucket user create <username> --admin` inside the container.",
        );
      }
    }
    if (!config.publicUrl) {
      logger.warn(
        "SB_PUBLIC_URL is not set: invite and reset links cannot be built (the API returns codes only) " +
          "and cookie-authenticated requests must send the header X-SoundBucket-Client: web.",
      );
    }

    const ffprobe = await (opts.probe ?? probeFfprobe)();
    if (!ffprobe.ok) logger.error({ detail: ffprobe.detail }, "ffprobe unavailable");

    const server = buildServer({
      logger,
      metrics,
      version,
      metricsToken: config.metricsToken,
      hsts: config.publicUrl?.startsWith("https://") === true,
      trustedProxies: config.trustedProxies,
      clientIpHeader: config.clientIpHeader,
      auth: {
        services: auth,
        config,
        media,
        metrics,
        libraryCreated: (lib) => {
          if (isScannable(lib.kind)) scans.start(lib, { trigger: "manual" });
          driveRuntime?.watch(lib.id);
        },
        uploads,
        drive,
        usage,
      },
      uploadChunkBytes: config.uploads.chunkBytes,
      lidarr: { service: lidarr, covers: lidarrCovers, metrics: metrics.lidarr },
      media: {
        db: opened.db,
        items,
        sermons,
        progress,
        music,
        playlists,
        plays,
        likes: personal.likes,
        home: personal.home,
        radio: personal.radio,
        scans,
        podcasts,
        shares,
        registry,
        limiter: new DownloadLimiter(config.downloads.maxPerUser, config.downloads.maxBgPerUser),
        driveLimiter: driveRuntime?.limiter,
        usage,
        config,
        metrics,
        now: Date.now,
      },
      androidCertSha256: config.androidCertSha256,
      web: {
        webDir: config.webDir,
        mediaOrigin: config.s3.endpoint,
        devNoCache: config.devNoCache,
      },
      readiness: createReadiness({
        sqlite: opened.sqlite,
        media,
        ffprobe,
        listBackups: () => service.list(),
        maxAgeHours: config.backup.maxAgeHours,
        userLibraries:
          config.uploads.userLibraryPrefix && config.uploads.userLibraryBucket !== config.s3.bucket
            ? storage.registry.forBucket(config.uploads.userLibraryBucket)
            : undefined,
      }),
    });
    cleanups.push(async () => {
      // Stop taking requests first (new connections refused, idle keep-alive sockets closed), then
      // wait for background work, then cut what is still open: an active stream must not hold
      // shutdown past the deadline.
      const closed = server.close();
      server.server.closeIdleConnections();
      await drainAll();
      server.server.closeAllConnections();
      await Promise.race([closed, sleep(remaining())]);
    });
    const address = await server.listen({ host: config.host, port: config.port });
    const scheduler = new Scheduler({
      backup: service,
      logger,
      metrics,
      cron: config.backup.cron,
      verifyCron: config.backup.verifyCron,
      maxAgeHours: config.backup.maxAgeHours,
      now,
      catchUpDelayMs: opts.catchUpDelayMs,
      housekeeping: {
        run: () => {
          const removed = auth.housekeeping.run();
          // Audio-cache expiry and the retention sweep; it logs its own failures.
          podcasts.housekeeping().catch((err) => {
            logger.error({ err: errMsg(err) }, "podcast housekeeping failed");
          });
          return removed;
        },
      },
      podcasts: config.podcasts.enabled
        ? { cron: config.podcasts.pollCron, run: () => podcasts.runPass() }
        : undefined,
      shares: { cron: "23 * * * *", run: () => shares.purge() },
      scan: { cron: config.scan.cron, run: () => startScans("schedule") },
      enrich: enricher
        ? { cron: config.musicbrainz.cron, run: () => (enricher as MusicBrainzEnricher).runPass() }
        : undefined,
    });
    scheduler.start();
    // With read-only S3 the janitor still runs for Drive staging (Drive has its own read-only switch).
    if (!uploads.runtime.readOnly || drive.uploads) {
      // Returning the promise lets croner's `protect` skip a tick while a pass is still running.
      const janitorJob = new Cron(config.uploads.janitorCron, { protect: true }, () =>
        uploads.janitor.run(),
      );
      cleanups.push(() => void janitorJob.stop());
      void uploads.janitor.run({ startup: true });
    }
    if (lidarr && lidarrPoller) {
      const poller = lidarrPoller;
      poller.start();
      cleanups.push(() => poller.stop());
      // Informational only: a Lidarr outage or a wrong setting never stops SoundBucket starting.
      void lidarr.adminStatus().then(
        (st) => {
          if (!st.reachable) {
            logger.warn(
              { error: st.error },
              "Lidarr is not reachable (run `soundbucket lidarr test`)",
            );
          } else if (!st.rootFolderOk || !st.qualityProfile.ok || !st.metadataProfile.ok) {
            logger.warn(
              {
                rootFolderOk: st.rootFolderOk,
                qualityProfileOk: st.qualityProfile.ok,
                metadataProfileOk: st.metadataProfile.ok,
              },
              "Lidarr settings do not match SB_LIDARR_ROOT_FOLDER or the profile names (run `soundbucket lidarr test`)",
            );
          }
        },
        () => undefined,
      );
    }
    if (config.scan.onStart) startScans("startup");
    void scheduler.runSharesJob(); // clip files of links that ended while the server was down
    scheduler.runHousekeepingJob(); // also at every start, in case the process rarely stays up for a day
    cleanups.push(() => scheduler.stop());

    logger.info({ address, version }, "SoundBucket listening");
    let stopping: Promise<void> | undefined;
    return {
      config,
      logger,
      server,
      address,
      backup: service,
      auth,
      scans,
      uploads,
      usage,
      metrics,
      lidarr,
      stop: () => {
        if (!stopping) deadlineAt = Date.now() + deadlineMs;
        stopping ??= unwind();
        return stopping;
      },
    };
  } catch (err) {
    deadlineAt = Date.now() + deadlineMs;
    await unwind();
    throw err;
  }
}

export interface ProcessErrorDeps {
  logger: Logger;
  metrics: Pick<Metrics, "processErrors">;
  stop: () => Promise<void>;
  exit: (code: number) => void;
  /** Hard cap on the graceful stop after an uncaught exception. Default 10 s. */
  stopTimeoutMs?: number;
}

/**
 * Process-wide error handlers. An unhandled rejection is logged and counted, and the process
 * keeps running: it is the only replica, and Node's default (exit) would drop every stream with
 * no log line tied to the cause. An uncaught exception leaves state unknown, so it is logged,
 * counted, and followed by a bounded graceful stop and exit code 1.
 */
export function installProcessErrorHandlers(proc: NodeJS.EventEmitter, deps: ProcessErrorDeps) {
  const { logger, metrics } = deps;
  const onRejection = (reason: unknown) => {
    metrics.processErrors.inc({ kind: "rejection" });
    logger.error(
      { err: errMsg(reason), stack: reason instanceof Error ? reason.stack : undefined },
      "unhandled promise rejection (kept running)",
    );
  };
  let crashing = false;
  const onException = (err: unknown) => {
    metrics.processErrors.inc({ kind: "exception" });
    logger.fatal(
      { err: errMsg(err), stack: err instanceof Error ? err.stack : undefined },
      "uncaught exception; shutting down",
    );
    if (crashing) return;
    crashing = true;
    const cap = new Promise<void>((r) => setTimeout(r, deps.stopTimeoutMs ?? 10_000).unref());
    void Promise.race([deps.stop().catch(() => undefined), cap]).finally(() => deps.exit(1));
  };
  proc.on("unhandledRejection", onRejection);
  proc.on("uncaughtException", onException);
  return () => {
    proc.off("unhandledRejection", onRejection);
    proc.off("uncaughtException", onException);
  };
}

/** `serve`: start, then shut down gracefully on SIGTERM/SIGINT (second signal forces exit). */
export async function runServe(opts: StartOptions = {}): Promise<void> {
  const app = await startApp(opts);
  const log = app.logger;
  installProcessErrorHandlers(process, {
    logger: log,
    metrics: app.metrics,
    stop: () => app.stop(),
    exit: (code) => process.exit(code),
  });
  let signalled = false;
  const onSignal = (sig: string) => {
    if (signalled) {
      log.warn({ sig }, "second signal; forcing exit");
      process.exit(1);
    }
    signalled = true;
    log.info({ sig }, "shutting down");
    app.stop().then(
      () => process.exit(0),
      (err) => {
        log.error({ err: errMsg(err) }, "shutdown failed");
        process.exit(1);
      },
    );
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
}
