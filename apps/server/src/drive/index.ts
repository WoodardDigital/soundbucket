import type { Secrets } from "../auth/crypto.js";
import type { DriveSettings } from "../config.js";
import type { Db } from "../db/client.js";
import { GoogleClient } from "../google/client.js";
import { type GoogleEndpoints, PRODUCTION_ENDPOINTS } from "../google/endpoints.js";
import { CredentialLimiters } from "../google/rate.js";
import type { Logger } from "../lib/logger.js";
import type { Metrics } from "../metrics.js";
import type { Resolver, SafeFetch, Transport } from "../podcasts/safe-fetch.js";
import { createCredentials } from "./credentials.js";
import { createDriveLibraries } from "./libraries.js";
import { createDrivePodcasts } from "./podcast-store.js";
import { createDriveRuntime, type DriveRuntime } from "./runtime.js";
import { createDriveService, type DriveService } from "./service.js";
import { createDriveUploads } from "./uploads.js";

export interface DriveOptions {
  db: Db;
  config: DriveSettings;
  secrets: Secrets;
  metrics: Pick<Metrics, "drive">;
  logger: Logger;
  version: string;
  now?: () => number;
  /** Tests only: the fake Drive's endpoints, transport and clock hooks. Production uses the constants. */
  endpoints?: GoogleEndpoints;
  resolver?: Resolver;
  transport?: Transport;
  fetch?: SafeFetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** Wire the Google client, the credential store and the connection service over one database. */
export function createDrive(o: DriveOptions): DriveService {
  const now = o.now ?? Date.now;
  const limiters = new CredentialLimiters({ rps: o.config.rpsPerCredential, now, sleep: o.sleep });
  const google = new GoogleClient({
    endpoints: o.endpoints ?? PRODUCTION_ENDPOINTS,
    limiters,
    metrics: o.metrics.drive,
    userAgent: `SoundBucket/${o.version}`,
    resolver: o.resolver,
    transport: o.transport,
    fetch: o.fetch,
    sleep: o.sleep,
    random: o.random,
    now,
  });
  const credentials = createCredentials({
    db: o.db,
    secrets: o.secrets,
    google,
    config: o.config,
    metrics: o.metrics.drive,
    now,
  });
  google.setTokenProvider((id, fn, opts) => credentials.withAccessToken(id, fn, opts));
  o.metrics.drive.setCredentialStats(() => credentials.statusCounts());
  const svc = createDriveService({
    db: o.db,
    config: o.config,
    secrets: o.secrets,
    google,
    credentials,
    logger: o.logger,
    now,
  });
  if (o.config.enabled) {
    // 6a.1: the operator sees which modes are on, the scope of mode C, and the exact redirect URI to
    // register in the Google Cloud console. No secret is logged.
    const modes = svc.availableModes();
    o.logger.info(
      {
        modes,
        ...(modes.includes("server") ? { serverAppScope: o.config.appScope } : {}),
        redirectUri: o.config.redirectUri ?? null,
        readOnly: o.config.readOnly,
      },
      "google drive enabled",
    );
  }
  return {
    ...svc,
    credentials,
    google,
    runtime: null,
    libraries: null,
    uploads: null,
    podcasts: null,
  };
}

export interface AttachOptions {
  db: Db;
  config: DriveSettings;
  dataDir: string;
  metrics: Pick<Metrics, "drive">;
  logger: Logger;
  now?: () => number;
  limiter?: import("./limiter.js").DriveLimiter;
  blockBytes?: number;
  /** Needed for the sealed resumable-session URIs of uploads. */
  secrets?: Secrets;
  /** Resumable chunk size of preserved podcast copies (tests use small chunks). */
  podcastChunkBytes?: number;
  libraries: {
    createDrive: Parameters<typeof createDriveLibraries>[0]["createRow"];
    delete: (id: string) => boolean;
    get: (id: string) => import("../db/schema.js").Library | undefined;
  };
}

/** Build the run-time half (node cache, block cache, probe proxy, library service) over a Drive service. */
export function attachDriveRuntime(drive: DriveService, o: AttachOptions): DriveRuntime {
  const runtime = createDriveRuntime({
    db: o.db,
    drive,
    config: o.config,
    dataDir: o.dataDir,
    metrics: o.metrics.drive,
    logger: o.logger,
    now: o.now ?? Date.now,
    limiter: o.limiter,
    blockBytes: o.blockBytes,
  });
  drive.runtime = runtime;
  drive.libraries = createDriveLibraries({
    db: o.db,
    drive,
    runtime: () => runtime,
    createRow: (i) => o.libraries.createDrive(i),
    removeRow: (id) => o.libraries.delete(id),
    getRow: (id) => o.libraries.get(id),
  });
  if (o.secrets) {
    drive.uploads = createDriveUploads({
      db: o.db,
      drive,
      runtime: () => runtime,
      secrets: o.secrets,
      metrics: o.metrics.drive,
      logger: o.logger,
      now: o.now ?? Date.now,
    });
    runtime.hooks.refreshed = (lib) => drive.uploads?.clearSticky(lib.id);
    // Podcast libraries on Drive: preserved copies are written through the same guarded writer.
    drive.podcasts = createDrivePodcasts({
      db: o.db,
      drive,
      runtime: () => runtime,
      writer: drive.uploads.writer,
      logger: o.logger,
      now: o.now ?? Date.now,
      chunkBytes: o.podcastChunkBytes,
    });
  }
  return runtime;
}

export type { DriveService } from "./service.js";
