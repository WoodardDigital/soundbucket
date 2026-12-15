/**
 * Everything the Drive libraries share at run time: the node-cache sync, the block cache, the
 * limiters, the reader and the loopback probe proxy, plus the registry that picks a store per library
 * (PHASE6-SPEC 6a.15) and the scan glue (refresh before a scan, changes poll, weekly full run).
 */
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import type { DriveSettings } from "../config.js";
import type { Db } from "../db/client.js";
import { driveNodes, driveSyncState, type Library, libraries } from "../db/schema.js";
import { GoogleError } from "../google/errors.js";
import type { DriveMetrics } from "../google/metrics.js";
import { HttpError } from "../http/errors.js";
import type { Logger } from "../lib/logger.js";
import type { ScanService } from "../scan/service.js";
import type { LibraryRef, StoreRegistry } from "../storage/registry.js";
import type { ObjectStore } from "../storage/s3.js";
import { BlockCache } from "./blockcache.js";
import type { DriveService } from "./index.js";
import { type DriveLibraryConfig, LibraryConfigError, parseLibraryConfig } from "./lib-config.js";
import { DriveLimiter } from "./limiter.js";
import { ProbeProxy } from "./probe-proxy.js";
import { createReader } from "./reader.js";
import { DriveStorage } from "./storage.js";
import { createDriveSync, DriveSyncError, type SyncTarget } from "./sync.js";

/** A refresh failed in a way worth showing on the scan run. Never contains a Google body or a token. */
export class PrepareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrepareError";
  }
}

export interface DriveRuntimeDeps {
  db: Db;
  drive: DriveService;
  config: DriveSettings;
  dataDir: string;
  metrics: DriveMetrics;
  logger: Logger;
  now: () => number;
  /** Tests share one limiter with the media routes; production lets the runtime make it. */
  limiter?: DriveLimiter;
  /** Tests use tiny blocks so small fixtures span several; production is 4 MiB. */
  blockBytes?: number;
}

export function createDriveRuntime(o: DriveRuntimeDeps) {
  const { db, drive, config, metrics } = o;
  const cache = new BlockCache({
    dir: join(o.dataDir, "cache", "drive"),
    maxBytes: config.cacheBytes,
    blockBytes: o.blockBytes,
    onEvict: () => metrics?.cacheBlocks.inc({ result: "evict" }),
  });
  metrics?.setCacheBytes(() => cache.bytes);
  const limiter =
    o.limiter ??
    new DriveLimiter({
      perUser: config.maxStreamsPerUser,
      perLibrary: config.maxStreamsPerLibrary,
      global: config.maxStreamsGlobal,
    });
  const sync = createDriveSync({
    db,
    api: drive.api,
    maxFiles: config.maxFiles,
    metrics,
    now: o.now,
  });
  const hooks: {
    /** A played file changed or vanished: queue a scoped scan of its folder. */
    contentChanged?: (libraryId: string, fileId: string) => void;
    /** The Google account behind a library was replaced: its cache was discarded, rescan fully. */
    accountReplaced?: (lib: Library) => void;
    /** A whole-library refresh ran: re-check what the library can do (write ability). */
    refreshed?: (lib: Library) => void;
  } = {};
  const reader = createReader({
    api: drive.api,
    sync,
    cache,
    limiter,
    metrics,
    now: o.now,
    onContentChanged: (libraryId, fileId) => hooks.contentChanged?.(libraryId, fileId),
    onFileGone: (libraryId, fileId) => hooks.contentChanged?.(libraryId, fileId),
  });
  const storages = new Map<string, DriveStorage>();
  let proxy: ProbeProxy | null = null;
  const storageFor = (libraryId: string): DriveStorage => {
    let s = storages.get(libraryId);
    if (!s) {
      s = new DriveStorage(
        {
          db,
          sync,
          reader,
          credentials: drive.credentials,
          probe: () => proxy,
          api: drive.api,
        },
        libraryId,
      );
      storages.set(libraryId, s);
    }
    return s;
  };
  proxy = new ProbeProxy({
    sourceFor: (libraryId) => storageFor(libraryId).asProbeSource(),
    now: o.now,
  });

  const driveLibraries = (credentialId: string): Library[] =>
    db.select().from(libraries).where(eq(libraries.credentialId, credentialId)).all();

  // Disconnect and a replaced Google account: caches and tokens of the credential's libraries go.
  drive.credentials.onWipe((credentialId) => {
    for (const lib of driveLibraries(credentialId)) {
      cache.purgeLibrary(lib.id);
      proxy?.revokeLibrary(lib.id);
    }
  });
  drive.onAccountReplaced((credentialId) => {
    for (const lib of driveLibraries(credentialId)) {
      db.delete(driveNodes).where(eq(driveNodes.libraryId, lib.id)).run();
      db.delete(driveSyncState).where(eq(driveSyncState.libraryId, lib.id)).run();
      sync.invalidate(lib.id);
      cache.purgeLibrary(lib.id);
      proxy?.revokeLibrary(lib.id);
      hooks.accountReplaced?.(lib);
    }
  });

  function target(
    lib: Pick<Library, "id" | "credentialId" | "ownerUserId" | "storageConfigJson">,
  ): {
    t: SyncTarget;
    cfg: DriveLibraryConfig;
  } {
    const cfg = parseLibraryConfig(lib.storageConfigJson);
    // Rule 4: the credential must be the owner's, and connected.
    const cred = drive.credentials.forOwner(lib.credentialId, lib.ownerUserId);
    if (cred.status !== "connected") {
      throw new GoogleError("grant_revoked", cred.statusDetail ?? cred.status);
    }
    return {
      t: { libraryId: lib.id, credentialId: cred.id, rootId: cfg.rootId, driveId: cfg.driveId },
      cfg,
    };
  }

  const describe = (e: unknown): PrepareError => {
    if (e instanceof PrepareError) return e;
    if (e instanceof DriveSyncError) return new PrepareError(e.message);
    if (e instanceof LibraryConfigError) return new PrepareError("Drive library is not configured");
    if (e instanceof GoogleError) {
      return new PrepareError(
        e.kind === "grant_revoked" || e.kind === "client_invalid"
          ? "Google Drive needs to be reconnected"
          : `Google Drive refresh failed (${e.kind})`,
      );
    }
    return new PrepareError("Google Drive refresh failed");
  };

  /**
   * Podcast libraries on Drive are never listed, polled or scanned (DRIVE-PODCASTS-SPEC P1): their
   * node rows are only what SoundBucket wrote, and nothing a user drops into the folder is adopted.
   */
  const syncs = (lib: Pick<Library, "kind">): boolean => lib.kind !== "podcast";

  // --- changes poll: one jittered (±20 %) timer chain per Drive library ---------------------------
  const timers = new Map<string, NodeJS.Timeout>();
  let pollScans: Pick<ScanService, "start" | "startScoped"> | null = null;
  const rand = Math.random;
  const schedule = (libraryId: string): void => {
    const row = db
      .select({ kind: libraries.kind })
      .from(libraries)
      .where(eq(libraries.id, libraryId))
      .get();
    if (row?.kind === "podcast") return; // never polled (DRIVE-PODCASTS-SPEC P1)
    if (!pollScans || config.pollSeconds === 0 || timers.has(libraryId)) return;
    const delay = config.pollSeconds * 1000 * (0.8 + 0.4 * rand());
    const timer = setTimeout(() => {
      timers.delete(libraryId);
      const lib = db.select().from(libraries).where(eq(libraries.id, libraryId)).get();
      if (!lib || lib.storageType !== "gdrive" || !syncs(lib) || !pollScans) return;
      void api_pollOnce(lib, pollScans).finally(() => schedule(libraryId));
    }, delay);
    timer.unref();
    timers.set(libraryId, timer);
  };
  // Declared below; the timer callback only runs after the object exists.
  // biome-ignore lint/style/useConst: assigned once the returned object is built
  let api_pollOnce: (
    lib: Library,
    scans: Pick<ScanService, "start" | "startScoped">,
  ) => Promise<void>;

  const runtime = {
    cache,
    limiter,
    sync,
    reader,
    probe: proxy,
    storageFor,
    target,
    hooks,
    describe,

    /** Start the loopback probe listener (Drive enabled only). */
    startProbeProxy: () => proxy?.start(),
    async close(): Promise<void> {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      pollScans = null;
      await proxy?.stop();
    },

    /**
     * Run before the scanner lists a Drive library. A whole-library run refreshes the node cache (a full
     * listing when asked or when there is no page token yet, the changes feed otherwise); a scoped run
     * was already preceded by the refresh that produced its scope.
     */
    async prepare(
      lib: Library,
      ctx: { trigger: string; full: boolean; scoped: boolean },
    ): Promise<{ confirmedGone?: string[] } | undefined> {
      if (lib.storageType !== "gdrive" || ctx.scoped || !syncs(lib)) return;
      if (ctx.trigger === "manual" || ctx.full) hooks.refreshed?.(lib);
      try {
        const { t } = target(lib);
        if (ctx.full) {
          await sync.full(t);
          return;
        }
        if (ctx.trigger === "poll") return; // the poller just ran the incremental refresh
        const res = await sync.incremental(t);
        if (res.mode === "incremental" && (await sync.rootHasUnknownChildren(t))) {
          await sync.full(t);
          return;
        }
        if (res.mode === "incremental" && res.removedKeys?.length) {
          return { confirmedGone: res.removedKeys.map((k) => lib.prefix + k) };
        }
      } catch (e) {
        throw describe(e);
      }
    },

    /** One changes-feed poll of a library: refresh the cache, then queue the scan it calls for. */
    async pollOnce(lib: Library, scans: Pick<ScanService, "start" | "startScoped">): Promise<void> {
      if (lib.storageType !== "gdrive" || !syncs(lib)) return;
      try {
        // A credential that needs reconnecting stays quiet until it is connected again.
        if (drive.credentials.forOwner(lib.credentialId, lib.ownerUserId).status !== "connected") {
          return;
        }
      } catch {
        // fall through: `target` reports the real problem
      }
      try {
        const { t } = target(lib);
        const res = await sync.incremental(t);
        const confirmedGone =
          res.mode === "incremental" ? (res.removedKeys ?? []).map((k) => lib.prefix + k) : [];
        if (res.scopes === "full") {
          scans.start(lib, { trigger: "poll", confirmedGone });
        } else if (res.scopes.length > 0) {
          scans.startScoped(lib, res.scopes, { trigger: "poll", confirmedGone });
        }
      } catch (e) {
        o.logger.warn(
          { libraryId: lib.id, reason: describe(e).message },
          "drive changes poll failed",
        );
      }
    },

    libraryRows(): Library[] {
      return db.select().from(libraries).where(eq(libraries.storageType, "gdrive")).all();
    },
    libraryRow(id: string): Library | undefined {
      return db
        .select()
        .from(libraries)
        .where(and(eq(libraries.id, id), eq(libraries.storageType, "gdrive")))
        .get();
    },

    /** Drive libraries whose folder is listed and scanned (every kind but podcast). */
    syncedLibraryRows(): Library[] {
      return this.libraryRows().filter(syncs);
    },
    syncs,

    /** Start polling every Drive library (no-op with `SB_DRIVE_POLL_SECONDS=0`). */
    startPolling(scans: Pick<ScanService, "start" | "startScoped">): void {
      pollScans = scans;
      for (const lib of this.syncedLibraryRows()) schedule(lib.id);
    },
    /** A library was created: poll it too. */
    watch(libraryId: string): void {
      schedule(libraryId);
    },
    stopPolling(): void {
      pollScans = null;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
  api_pollOnce = (lib, scans) => runtime.pollOnce(lib, scans);
  return runtime;
}

export type DriveRuntime = ReturnType<typeof createDriveRuntime>;

/** The S3 registry plus Drive libraries: `forLibrary` dispatches on the library's storage type. */
export class CombinedRegistry implements StoreRegistry<ObjectStore | DriveStorage> {
  constructor(
    private readonly s3: StoreRegistry<ObjectStore>,
    private readonly drive: Pick<DriveRuntime, "storageFor"> | null,
  ) {}

  get media(): ObjectStore {
    return this.s3.media;
  }

  forBucket(name: string): ObjectStore {
    return this.s3.forBucket(name);
  }

  forLibrary(lib: LibraryRef): ObjectStore | DriveStorage {
    if (lib.storageType === "gdrive") {
      if (!this.drive || !lib.id) {
        throw new HttpError(409, "drive_disabled", "Google Drive is turned off on this server.");
      }
      return this.drive.storageFor(lib.id);
    }
    return this.s3.forLibrary(lib);
  }
}
