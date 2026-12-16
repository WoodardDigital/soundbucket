import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DriveSettings } from "../../src/config.js";
import { loadConfig } from "../../src/config.js";
import { attachDriveRuntime, createDrive, type DriveService } from "../../src/drive/index.js";
import { DriveLimiter } from "../../src/drive/limiter.js";
import { CombinedRegistry, type DriveRuntime } from "../../src/drive/runtime.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import type { Metrics } from "../../src/metrics.js";
import type { PodcastEnv as PodcastModuleEnv } from "../../src/podcasts/env.js";
import type { PodcastsApi } from "../../src/podcasts/index.js";
import { LibraryScanner, type ScanStore } from "../../src/scan/scanner.js";
import { MusicScanner } from "../../src/scan/strategy-music.js";
import type { StoreRegistry } from "../../src/storage/registry.js";
import type { ObjectStore } from "../../src/storage/s3.js";
import { createUploads, type UploadsService } from "../../src/uploads/index.js";
import { driveSettings, USER_CLIENT_ID, USER_CLIENT_SECRET } from "./drive-env.js";
import { type FakeDrive, startFakeDrive } from "./fake-drive.js";
import { makeMediaEnv } from "./media-env.js";

export interface DriveMediaOptions {
  config?: Partial<DriveSettings>;
  /** Replace the real ffprobe-based probe with a stub (fast scans over fake bytes). */
  probeFile?: (key: string) => Promise<never>;
  cacheDir?: string;
  /** Tests: capture what the Drive runtime logs. */
  runtimeLogger?: { warn: (...a: unknown[]) => void; [k: string]: unknown };
  blockBytes?: number;
  /** Mount the uploads routes over the Drive backend (chunk size in bytes, a multiple of 256 KiB). */
  uploads?: {
    chunkBytes?: number;
    env?: Record<string, string>;
    /** Simulate a crash at a named commit point (throw `CrashError`). */
    fault?: (point: string) => void | Promise<void>;
  };
  /**
   * Build the podcast services over the env (Drive podcast libraries). `driveStore` resolves through
   * the Drive runtime at call time.
   */
  podcasts?: (
    env: import("./auth-env.js").AuthEnv,
    ctx: { metrics: Metrics; artDir: string },
    driveStore: NonNullable<PodcastModuleEnv["driveStore"]>,
  ) => PodcastsApi;
  /** Resumable chunk size of preserved podcast copies. */
  podcastChunkBytes?: number;
}

/** An ffprobe result that accepts anything (uploads tests that do not need the real tools). */
export const OK_PROBE = {
  ok: true as const,
  result: {
    durationMs: 5000,
    bitrate: 1,
    codec: "mp3",
    sampleRate: 44100,
    channels: 2,
    tags: {} as Record<string, string>,
    chapters: [],
    attachedPicStream: null,
  },
};

/**
 * Fake Google + the real scanners, media routes, scan service and Drive runtime over one temp DB. The S3
 * registry is a spy that fails on any use: a Drive library must never reach S3.
 */
export async function makeDriveMediaEnv(o: DriveMediaOptions = {}) {
  const fake = await startFakeDrive();
  fake.registerClient(USER_CLIENT_ID, USER_CLIENT_SECRET);
  const s3Calls: string[] = [];
  const spy = new Proxy(
    {},
    {
      get(_t, prop) {
        return (...a: unknown[]) => {
          s3Calls.push(`${String(prop)}(${a.length})`);
          throw new Error(`S3 must not be used by a Drive library: ${String(prop)}`);
        };
      },
    },
  ) as ObjectStore;
  const s3: StoreRegistry<ObjectStore> = {
    media: spy,
    forBucket: () => spy,
    forLibrary: () => spy,
  };
  let runtime!: DriveRuntime;
  let drive!: DriveService;
  let combined!: CombinedRegistry;
  const dataDir = o.cacheDir ?? mkdtempSync(join(tmpdir(), "sb-drive-"));
  const config = driveSettings({ cacheBytes: 64 * 1024 * 1024, ...o.config });
  const limiter = new DriveLimiter({
    perUser: config.maxStreamsPerUser,
    perLibrary: config.maxStreamsPerLibrary,
    global: config.maxStreamsGlobal,
  });
  const lazy: StoreRegistry<ScanStore | ObjectStore> = {
    get media() {
      return s3.media;
    },
    forBucket: (n) => s3.forBucket(n),
    forLibrary: (l) => combined.forLibrary(l),
  };
  const settings = (artDir: string) => ({
    probeConcurrency: 2,
    probeTimeoutMs: 60_000,
    missingGraceMs: 72 * 3_600_000,
    ffprobePath: "ffprobe",
    ffmpegPath: "ffmpeg",
    artDir,
    // Distinct from the Google client's `SoundBucket/test`, so the fake can tell ffprobe from the server.
    version: "ffprobe-ua",
  });
  // The uploads service needs the scan service, which exists only after the env is built: routes get a
  // proxy that forwards to the real one once it is created.
  let realUploads!: UploadsService;
  const uploadsProxy = new Proxy({} as UploadsService, {
    get: (_t, k) => (realUploads as never)[k],
  });
  const probedUrls: { url: string; ext: string }[] = [];
  let driveMetrics!: Metrics;
  const uploadCfg = o.uploads
    ? loadConfig({
        SB_S3_ENDPOINT: "http://127.0.0.1:9",
        SB_S3_BUCKET: "media",
        SB_S3_ACCESS_KEY_ID: "a",
        SB_S3_SECRET_ACCESS_KEY: "b",
        SB_SECRET_KEY: "x".repeat(40),
        SB_PUBLIC_URL: "https://sb.example.test",
        ...o.uploads.env,
      })
    : null;
  if (uploadCfg && o.uploads?.chunkBytes) uploadCfg.uploads.chunkBytes = o.uploads.chunkBytes;
  const env = makeMediaEnv({
    ...(o.podcasts
      ? {
          makePodcasts: (e, ctx) =>
            (o.podcasts as NonNullable<DriveMediaOptions["podcasts"]>)(
              e,
              ctx,
              (id) => drive?.podcasts?.storeFor(id) ?? null,
            ),
        }
      : {}),
    registry: lazy,
    driveLimiter: limiter,
    auth: { requireTotp: "none" },
    ...(o.uploads
      ? {
          uploads: () => uploadsProxy,
          uploadChunkBytes: o.uploads.chunkBytes ?? 262_144,
        }
      : {}),
    makeScanner: (e, { artDir, metrics }) =>
      new LibraryScanner({
        db: e.opened.db,
        registry: lazy as never,
        settings: settings(artDir),
        logger: createSilentLogger(),
        metrics,
        now: () => Date.now(),
        ...(o.probeFile ? { probeFile: o.probeFile as never } : {}),
      }),
    makeMusicScanner: (e, { artDir, metrics }) =>
      new MusicScanner({
        db: e.opened.db,
        registry: lazy as never,
        settings: settings(artDir),
        logger: createSilentLogger(),
        metrics,
        now: () => Date.now(),
        ...(o.probeFile ? { probeFile: o.probeFile as never } : {}),
      }),
    drive: ({ env: e, metrics, logger }) => {
      driveMetrics = metrics;
      drive = createDrive({
        db: e.opened.db,
        config,
        secrets: e.svc.secrets,
        metrics,
        logger: logger as never,
        version: "test",
        endpoints: fake.endpoints,
        sleep: async () => undefined,
        random: () => 0.5,
      });
      runtime = attachDriveRuntime(drive, {
        db: e.opened.db,
        config,
        dataDir,
        metrics,
        logger: (o.runtimeLogger ?? logger) as never,
        limiter,
        blockBytes: o.blockBytes,
        podcastChunkBytes: o.podcastChunkBytes,
        secrets: e.svc.secrets,
        libraries: e.svc.libraries,
      });
      combined = new CombinedRegistry(s3, runtime);
      return drive;
    },
  });
  env.scans.setPrepare((lib, ctx) => runtime.prepare(lib, ctx));
  await runtime.startProbeProxy();
  let uploadProbe: (url: string, ext: string) => Promise<never> = async (url, ext) => {
    probedUrls.push({ url, ext });
    return OK_PROBE as never;
  };
  if (uploadCfg) {
    realUploads = createUploads({
      db: env.opened.db,
      config: { ...uploadCfg, drive: config } as never,
      registry: s3,
      driveUploads: drive.uploads,
      auth: env.svc,
      metrics: driveMetrics,
      logger: createSilentLogger(),
      now: Date.now,
      stallMs: 2_000,
      fault: o.uploads?.fault,
      scans: {
        startScoped: (lib, scope, opt) => ({
          runId: env.scans.startScoped(lib, scope, opt).run.id,
        }),
        onRunFinished: (cb) => env.scans.onRunFinished(cb),
      },
      probe: ((url: string, ext: string) => uploadProbe(url, ext)) as never,
    });
  }

  async function user(name: string, p: { admin?: boolean } = {}) {
    const account = await env.addUser(name, { admin: p.admin });
    if (!p.admin) env.svc.users.update(account.id, { canUseDrive: true });
    const { cookie } = await env.login(account);
    return { account, cookie };
  }

  /** A connected mode A credential (fake client) and a Drive library on `folder`. */
  async function library(
    u: { cookie: string },
    folder: { id: string },
    name = "Drive Books",
    kind: "book" | "music" | "podcast" | "sermon" = "book",
    scopeLevel: "read" | "write" = "read",
  ) {
    const created = await env.api.post(
      "/api/drive/connections",
      {
        mode: "byo",
        label: "mine",
        scopeLevel,
        clientId: USER_CLIENT_ID,
        clientSecret: USER_CLIENT_SECRET,
      },
      { cookie: u.cookie },
    );
    const connectionId = created.json().connection.id as string;
    const auth = await env.api.post(
      `/api/drive/connections/${connectionId}/authorize`,
      {},
      { cookie: u.cookie },
    );
    const visit = fake.consent(auth.json().authUrl as string);
    await env.api.get(`/api/drive/oauth/callback?${visit.callbackQuery}`, { cookie: u.cookie });
    const res = await env.api.post(
      "/api/libraries",
      { name, kind, source: { type: "gdrive", connectionId, folder: folder.id } },
      { cookie: u.cookie },
    );
    return { res, connectionId, id: res.json().library?.id as string };
  }

  return {
    ...env,
    fake: fake as FakeDrive,
    drive,
    runtime,
    s3Calls,
    limiter,
    user,
    library,
    uploads: realUploads,
    uploadConfig: uploadCfg,
    driveMetrics,
    probedUrls,
    /** Replace the probe used by the commit step (default: accept everything and record the URL). */
    setUploadProbe(fn: (url: string, ext: string) => Promise<never>) {
      uploadProbe = fn;
    },
    async cleanup() {
      await realUploads?.close();
      await runtime.close();
      await env.scans.idle();
      await env.cleanup();
      await fake.stop();
    },
  };
}

export type DriveMediaEnv = Awaited<ReturnType<typeof makeDriveMediaEnv>>;
