import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { sql } from "drizzle-orm";
import type { Config } from "../../src/config.js";
import type { ServerDeps } from "../../src/http/server.js";
import { createItemsService } from "../../src/items/service.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import type { Metrics } from "../../src/metrics.js";
import { createMetrics } from "../../src/metrics.js";
import { createPersonalMusic } from "../../src/music/personal.js";
import { createPlaylistService, type PlaylistService } from "../../src/music/playlists.js";
import { createPlaysService, type PlaysService } from "../../src/music/plays.js";
import { mulberry32, type Random } from "../../src/music/rng.js";
import { createMusicService, type MusicService } from "../../src/music/service.js";
import { DownloadLimiter } from "../../src/playback/limiter.js";
import type { PodcastsApi } from "../../src/podcasts/index.js";
import { createProgressService } from "../../src/progress/service.js";
import type { LibraryScanner } from "../../src/scan/scanner.js";
import { ScanService } from "../../src/scan/service.js";
import { createSermonsService } from "../../src/sermons/service.js";
import type { BuildFn } from "../../src/shares/clip.js";
import { createShares, type SharesApi } from "../../src/shares/service.js";
import { UsageEstimator } from "../../src/usage/estimate.js";
import { UsageService } from "../../src/usage/service.js";
import type { AuthEnv } from "./auth-env.js";
import { type HttpEnvOptions, makeHttpEnv } from "./http-env.js";

/** A body that sends `first` bytes, then waits for `FakeStore.release()` before the rest. */
class HeldStream extends Readable {
  private started = false;

  constructor(
    private readonly data: Buffer,
    private readonly first: number,
    private readonly store: FakeStore,
  ) {
    super();
  }

  override _read(): void {
    if (this.started) return;
    this.started = true;
    this.push(this.data.subarray(0, this.first));
    this.store.waiters.push(() => {
      this.push(this.data.subarray(this.first));
      this.push(null);
    });
  }

  override _destroy(err: Error | null, cb: (error?: Error | null) => void): void {
    this.store.destroyed++;
    cb(err);
  }
}

/** An in-memory object store: presigning is fake, ranges work, streams can be made to stall. */
export class FakeStore {
  objects = new Map<string, Buffer>();
  gets: { key: string; range?: string; ifMatch?: string }[] = [];
  destroyed = 0;
  /** When set, `getObject` bodies emit this many bytes, then wait for `release()`. */
  hold: { first: number } | null = null;
  waiters: (() => void)[] = [];

  release(): void {
    for (const w of this.waiters.splice(0)) w();
  }

  async presignGet(key: string, ttl: number): Promise<string> {
    return `https://bucket.test/${encodeURIComponent(key)}?X-Amz-Signature=deadbeefdeadbeefdeadbeef&X-Amz-Expires=${ttl}`;
  }

  /** Current ETag per key (unquoted); a mismatching `ifMatch` fails like S3's 412. */
  etags = new Map<string, string>();

  async getObject(
    key: string,
    opts: { range?: string; ifMatch?: string; signal?: AbortSignal } = {},
  ) {
    this.gets.push({ key, range: opts.range, ifMatch: opts.ifMatch });
    const current = this.etags.get(key);
    if (opts.ifMatch && current !== undefined && current !== opts.ifMatch) {
      throw Object.assign(new Error("PreconditionFailed"), {
        name: "PreconditionFailed",
        $metadata: { httpStatusCode: 412 },
      });
    }
    const buf = this.objects.get(key);
    if (!buf) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
    let body = buf;
    let contentRange: string | undefined;
    if (opts.range) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(opts.range);
      if (m) {
        const a = Number(m[1]);
        const b = Number(m[2]);
        body = buf.subarray(a, b + 1);
        contentRange = `bytes ${a}-${b}/${buf.length}`;
      }
    }
    const stream = this.hold ? new HeldStream(body, this.hold.first, this) : Readable.from([body]);
    return { body: stream, contentLength: body.length, contentRange, etag: undefined };
  }
}

export interface SeedFile {
  key: string;
  size: number;
  etag?: string;
  durationMs?: number;
  status?: "ok" | "failed" | "pending";
  missing?: boolean;
}

export interface SeedBook {
  libraryId: string;
  sourceKey: string;
  title: string;
  authors?: string[];
  narrators?: string[];
  series?: { name: string; sequence: string | null };
  files: SeedFile[];
  addedAt?: number;
  chapters?: { startMs: number; endMs: number; title: string }[];
  subtitle?: string;
  /** Sermons: `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. */
  preachedOn?: string;
}

/** Insert a finished book directly (what a scan would have written). */
export function seedBook(env: AuthEnv, b: SeedBook): { itemId: string; fileIds: string[] } {
  const db = env.opened.db;
  const itemId = randomUUID();
  const t = b.addedAt ?? env.clock.t;
  let offset = 0;
  const fileIds: string[] = [];
  const run = (q: ReturnType<typeof sql>) => db.run(q);
  const duration = b.files.reduce((n, f) => n + (f.durationMs ?? 60_000), 0);
  run(
    sql`INSERT INTO items (id, library_id, kind, source_key, title, sort_title, duration_ms, fingerprint, added_at, updated_at, missing_since) VALUES (${itemId}, ${b.libraryId}, CASE (SELECT kind FROM libraries WHERE id = ${b.libraryId}) WHEN 'sermon' THEN 'sermon' ELSE 'book' END, ${b.sourceKey}, ${b.title}, ${b.title.toLowerCase()}, ${duration}, ${randomUUID()}, ${t}, ${t}, ${b.files.some((f) => f.missing) ? t : null})`,
  );
  run(
    sql`INSERT INTO books (item_id, subtitle, preached_on, metadata_source) VALUES (${itemId}, ${b.subtitle ?? null}, ${b.preachedOn ?? null}, 'scan')`,
  );
  b.files.forEach((f, idx) => {
    const id = randomUUID();
    fileIds.push(id);
    const dur = f.durationMs ?? 60_000;
    run(
      sql`INSERT INTO files (id, library_id, key, etag, size, mime, duration_ms, probe_status, first_seen_at, missing_since) VALUES (${id}, ${b.libraryId}, ${f.key}, ${f.etag ?? `etag${idx}`}, ${f.size}, 'audio/mpeg', ${dur}, ${f.status ?? "ok"}, ${t}, ${f.missing ? t : null})`,
    );
    run(
      sql`INSERT INTO book_files (item_id, file_id, idx, offset_ms) VALUES (${itemId}, ${id}, ${idx}, ${offset})`,
    );
    offset += dur;
  });
  (b.chapters ?? []).forEach((c, idx) => {
    run(
      sql`INSERT INTO chapters (item_id, idx, start_ms, end_ms, title) VALUES (${itemId}, ${idx}, ${c.startMs}, ${c.endMs}, ${c.title})`,
    );
  });
  const person = (name: string, role: string, idx: number) => {
    run(
      sql`INSERT OR IGNORE INTO people (id, name, sort_name) VALUES (${randomUUID()}, ${name}, ${name})`,
    );
    run(
      sql`INSERT INTO item_people (item_id, person_id, role, idx) SELECT ${itemId}, id, ${role}, ${idx} FROM people WHERE name = ${name}`,
    );
  };
  (b.authors ?? []).forEach((n, i) => {
    person(n, "author", i);
  });
  (b.narrators ?? []).forEach((n, i) => {
    person(n, "narrator", i);
  });
  if (b.series) {
    run(sql`INSERT OR IGNORE INTO series (id, name) VALUES (${randomUUID()}, ${b.series.name})`);
    run(
      sql`INSERT INTO item_series (item_id, series_id, sequence) SELECT ${itemId}, id, ${b.series.sequence} FROM series WHERE name = ${b.series.name}`,
    );
  }
  run(
    sql`INSERT INTO item_search (item_id, library_id, title, subtitle, authors, narrators, series) VALUES (${itemId}, ${b.libraryId}, ${b.title}, ${b.subtitle ?? ""}, ${(b.authors ?? []).join(" ")}, ${(b.narrators ?? []).join(" ")}, ${b.series?.name ?? ""})`,
  );
  return { itemId, fileIds };
}

export interface MediaEnvOptions extends Omit<HttpEnvOptions, "mediaDeps" | "libraryCreated"> {
  downloads?: { maxPerUser: number; maxBgPerUser: number };
  scanner?: Pick<LibraryScanner, "scan">;
  /** Build a real scanner over the env's database (integration tests). */
  makeScanner?: (
    env: AuthEnv,
    ctx: { artDir: string; metrics: Metrics },
  ) => Pick<LibraryScanner, "scan">;
  /** Build a real music scanner over the env's database (integration tests). */
  makeMusicScanner?: (
    env: AuthEnv,
    ctx: { artDir: string; metrics: Metrics },
  ) => Pick<LibraryScanner, "scan">;
  playlistLimits?: { maxPerUser: number; maxTracks: number };
  playMinSeconds?: number;
  /** Phase 8: `SB_LIKES_MAX` and the seeded random source of radio and smart playlists. */
  likesMax?: number;
  rng?: Random;
  /** Phase 4: build the podcast services over the env's database (podcast tests only). */
  makePodcasts?: (env: AuthEnv, ctx: { metrics: Metrics; artDir: string }) => PodcastsApi;
  /** Snippet sharing: mounts the share routes (`config` overrides the defaults, `build` fakes ffmpeg). */
  shares?: {
    config?: Partial<Config["shares"]>;
    build?: BuildFn;
    /** The clip store of a library (default: the env's store). */
    storeFor?: (libraryId: string) => unknown;
    headroomBytes?: number;
    waitMs?: number;
  };
  /** A real object store instead of the fake one. */
  store?: unknown;
  /** A `StoreRegistry` instead of one store (phase 5: a store per library bucket). */
  registry?: unknown;
  artDir?: string;
  /** Phase 6: the per-listener cap of proxied (Drive) playback. */
  driveLimiter?: unknown;
  /** Phase 7: build the Lidarr routes' dependencies over the env's scan service. */
  makeLidarr?: (ctx: {
    env: AuthEnv;
    scans: ScanService;
    metrics: Metrics;
  }) => ServerDeps["lidarr"];
}

/** HTTP env with the phase 2 routes over a fake object store and a stub (or real) scanner. */
export function makeMediaEnv(opts: MediaEnvOptions = {}) {
  const store = new FakeStore();
  const artDir = opts.artDir ?? mkdtempSync(join(tmpdir(), "sb-art-"));
  let metrics!: Metrics;
  let scans!: ScanService;
  let items!: ReturnType<typeof createItemsService>;
  let sermons!: ReturnType<typeof createSermonsService>;
  let progress!: ReturnType<typeof createProgressService>;
  let music!: MusicService;
  let playlists!: PlaylistService;
  let plays!: PlaysService;
  let personal!: ReturnType<typeof createPersonalMusic>;
  let usage!: UsageService;
  let podcasts: PodcastsApi | undefined;
  let shares: SharesApi | undefined;
  const clock = { t: 0 };
  const env = makeHttpEnv({
    ...opts,
    lidarr: opts.makeLidarr ? (e) => opts.makeLidarr?.({ env: e, scans, metrics }) : undefined,
    libraryCreated: (lib) => {
      if (
        lib.kind === "book" ||
        lib.kind === "sermon" ||
        (lib.kind === "music" && opts.makeMusicScanner)
      )
        scans.start(lib, { trigger: "manual" });
    },
    auth: { requireTotp: "none", ...opts.auth },
    mediaDeps: (e) => {
      metrics = createMetrics({ version: "test", dbPath: join(tmpdir(), "unused.db") });
      items = createItemsService({ db: e.opened.db });
      sermons = createSermonsService({ db: e.opened.db });
      metrics.setLibraryStats(() => items.libraryStats());
      usage = new UsageService({
        db: e.opened.db,
        now: () => e.clock.t,
        onBytes: (source, n) => metrics.servedBytes.inc({ source }, n),
      });
      const estimator = new UsageEstimator(e.opened.db, usage);
      progress = createProgressService({
        db: e.opened.db,
        now: () => e.clock.t,
        metrics,
        estimator,
      });
      music = createMusicService({ db: e.opened.db });
      playlists = createPlaylistService({
        db: e.opened.db,
        music,
        now: () => e.clock.t,
        limits: opts.playlistLimits ?? { maxPerUser: 200, maxTracks: 5000 },
        rng: opts.rng ?? mulberry32(1),
        onSmartEval: (s) => metrics.smartEvalSeconds.observe(s),
      });
      personal = createPersonalMusic({
        db: e.opened.db,
        music,
        now: () => e.clock.t,
        rng: opts.rng ?? mulberry32(2),
        likesMax: opts.likesMax ?? 10_000,
        metrics,
      });
      plays = createPlaysService({
        db: e.opened.db,
        music,
        playlists,
        now: () => e.clock.t,
        minSeconds: opts.playMinSeconds ?? 30,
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
      podcasts = opts.makePodcasts?.(e, { metrics, artDir });
      clock.t = e.clock.t;
      if (opts.shares) {
        const so = opts.shares;
        shares = createShares({
          db: e.opened.db,
          config: {
            enabled: true,
            maxMusicSeconds: 60,
            maxSpokenSeconds: 300,
            ttlDays: 30,
            maxActivePerUser: 100,
            maxPlaylistTracks: 200,
            cacheMaxMb: 4096,
            cacheIdleDays: 7,
            dir: join(artDir, "..", `sb-shares-${randomUUID()}`),
            ...so.config,
          },
          tmpDir: mkdtempSync(join(tmpdir(), "sb-share-tmp-")),
          now: () => e.clock.t,
          logger: createSilentLogger(),
          metrics,
          libraries: e.svc.libraries,
          music,
          items,
          podcasts,
          storeFor: (id) => (so.storeFor?.(id) ?? opts.store ?? store) as never,
          tools: { ffmpegPath: "ffmpeg", ffprobePath: "ffprobe" },
          version: "test",
          build: so.build,
          headroomBytes: so.headroomBytes ?? 0,
          waitMs: so.waitMs,
        });
      }
      const bookScanner = opts.makeScanner?.(e, { artDir, metrics }) ??
        opts.scanner ?? {
          scan: async () => ({ ok: true as const, counts: emptyCounts(), warnings: [] }),
        };
      scans = new ScanService({
        db: e.opened.db,
        scanner: bookScanner,
        musicScanner: opts.makeMusicScanner?.(e, { artDir, metrics }),
        logger: createSilentLogger(),
        metrics,
        now: () => e.clock.t,
      });
      return {
        db: e.opened.db,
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
        store: (opts.registry ? undefined : (opts.store ?? store)) as never,
        registry: opts.registry as never,
        driveLimiter: opts.driveLimiter as never,
        usage,
        limiter: new DownloadLimiter(
          opts.downloads?.maxPerUser ?? 2,
          opts.downloads?.maxBgPerUser ?? 6,
        ),
        config: {
          artDir,
          stream: { urlTtlSeconds: 21600 },
        } as Pick<Config, "artDir" | "stream">,
        metrics,
        now: () => e.clock.t,
      };
    },
  });
  /** A library with an admin, a listener (granted) and an outsider. */
  async function world(prefix = "books/") {
    const admin = await env.addUser("admin", { admin: true });
    const lib = env.svc.libraries.create({ name: "Books", kind: "book", prefix });
    const other = env.svc.libraries.create({ name: "Other", kind: "book", prefix: "other/" });
    const listener = await env.addUser("listener");
    const outsider = await env.addUser("outsider");
    env.svc.libraries.setGrant({ libraryId: lib.id, userId: listener.id, role: "listener" });
    return { admin, lib, other, listener, outsider };
  }
  /** Session cookie of a (non-admin or TOTP-less) user; admins need 2FA by default so tests relax it. */
  async function cookieFor(a: { username: string; password: string }) {
    return (await env.login(a)).cookie;
  }
  return {
    ...env,
    store,
    scans,
    items,
    sermons,
    progress,
    music,
    playlists,
    plays,
    usage,
    metrics,
    artDir,
    podcasts,
    get shares() {
      return shares as SharesApi;
    },
    world,
    cookieFor,
    seed: (b: SeedBook) => seedBook(env, b),
  };
}

function emptyCounts() {
  return {
    listed: 0,
    new: 0,
    changed: 0,
    unchanged: 0,
    missing: 0,
    purged: 0,
    probed: 0,
    probeFailed: 0,
    relinked: 0,
    items: 0,
  };
}
export type MediaEnv = ReturnType<typeof makeMediaEnv>;
