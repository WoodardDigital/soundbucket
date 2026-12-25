import { sql } from "drizzle-orm";
import { pino } from "pino";
import type { LidarrSettings } from "../../src/config.js";
import { createLidarrClient, type LidarrClient } from "../../src/lidarr/client.js";
import { type CoverFetcher, createCoverFetcher } from "../../src/lidarr/covers.js";
import { LidarrService } from "../../src/lidarr/service.js";
import { emptyCounts } from "../../src/scan/scanner.js";
import { type FakeAlbum, FakeLidarr } from "../fakes/lidarr.js";
import { type MediaEnvOptions, makeMediaEnv } from "./media-env.js";
import { seedAlbum } from "./music-seed-http.js";

export const WEBHOOK_PASSWORD = "sentinel-webhook-password-0123456789";
export const MBID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const MBID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
export const MBID_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

export const ALBUM_A: FakeAlbum = {
  mbid: MBID_A,
  title: "Alpha Record",
  artist: "The Alphas",
  year: 2001,
  type: "Album",
};
export const ALBUM_B: FakeAlbum = {
  mbid: MBID_B,
  title: "Beta Sessions",
  artist: "The Alphas",
  year: 2005,
  type: "EP",
};
export const ALBUM_C: FakeAlbum = {
  mbid: MBID_C,
  title: "Gamma Live",
  artist: "Gamma",
  year: 2010,
  type: "Album",
  secondaryTypes: ["Live"],
};

export interface LidarrEnvOptions {
  config?: Partial<LidarrSettings>;
  /** Scanner calls are recorded; `hold` makes them wait for `release()`. */
  holdScans?: boolean;
  /** Phase 9b: mount the OAuth and MCP endpoints (`SB_MCP=on`). */
  mcp?: { admin?: boolean };
  /** Replace the real cover fetcher (no network). */
  covers?: CoverFetcher;
  /** Snippet sharing (see `MediaEnvOptions.shares`). */
  shares?: MediaEnvOptions["shares"];
}

/** Media env + fake Lidarr + a real LidarrService, one music library fed by Lidarr. */
export async function makeLidarrEnv(o: LidarrEnvOptions = {}) {
  const fake = await new FakeLidarr().start();
  fake.catalogue.push({ ...ALBUM_A }, { ...ALBUM_B }, { ...ALBUM_C });
  const cfg: LidarrSettings = {
    enabled: true,
    url: fake.url,
    apiKey: fake.apiKey,
    libraryId: "",
    rootFolder: "/music",
    webhookPassword: WEBHOOK_PASSWORD,
    timeoutMs: 2000,
    pollSeconds: 120,
    requestsPerDay: 3,
    maxOpen: 5,
    staleDays: 14,
    rescanMinutes: [],
    ...o.config,
  };
  const scanCalls: { scope?: string[]; trigger: string }[] = [];
  const waiting: (() => void)[] = [];
  let hold = o.holdScans ?? false;
  const scanner = {
    scan: async (_lib: unknown, opts: { scope?: string[] }) => {
      scanCalls.push({ scope: opts.scope, trigger: "scan" });
      if (hold) await new Promise<void>((r) => waiting.push(r));
      return { ok: true as const, counts: emptyCounts(), warnings: [] };
    },
  };
  const serviceLogs: string[] = [];
  /** Manual timers for follow-up scans: `fireTimers(ms)` runs those due within `ms` from now. */
  let timerNow = 0;
  const timerQueue: { at: number; fn: () => void; id: number }[] = [];
  let timerId = 0;
  const timers = {
    set: (fn: () => void, ms: number) => {
      const id = ++timerId;
      timerQueue.push({ at: timerNow + ms, fn, id });
      return id;
    },
    clear: (h: unknown) => {
      const i = timerQueue.findIndex((t) => t.id === h);
      if (i >= 0) timerQueue.splice(i, 1);
    },
  };
  let service!: LidarrService;
  let client!: LidarrClient;
  const covers = o.covers ?? createCoverFetcher({ userAgent: "test" });
  const env = makeMediaEnv({
    mcp: o.mcp,
    shares: o.shares,
    scanner: scanner as never,
    makeLidarr: ({ env: e, scans, metrics }) => {
      client = createLidarrClient({
        baseUrl: cfg.url as string,
        apiKey: cfg.apiKey as string,
        timeoutMs: cfg.timeoutMs,
        qualityProfile: cfg.qualityProfile,
        metadataProfile: cfg.metadataProfile,
        rootFolderPath: cfg.rootFolder as string,
        metrics: metrics.lidarr,
      });
      service = new LidarrService({
        db: e.opened.db,
        config: cfg,
        client,
        libraries: e.svc.libraries,
        scans,
        audit: e.svc.audit,
        logger: pino({ level: "debug" }, { write: (l: string) => void serviceLogs.push(l) }),
        metrics,
        now: () => e.clock.t,
        timers,
      });
      service.attach();
      metrics.lidarr.setRequestStats(() => service.requestStats());
      return { service, covers, metrics: metrics.lidarr };
    },
  });
  const admin = await env.addUser("admin", { admin: true });
  const lib = env.svc.libraries.create({ name: "Music", kind: "music", prefix: "music/" });
  cfg.libraryId = lib.id;

  /** A user with a mode and (unless `grant: false`) a listener grant on the Lidarr library. */
  async function member(
    name: string,
    mode: "off" | "approval" | "auto",
    p: { grant?: boolean; role?: "listener" | "library_admin" } = {},
  ) {
    const a = await env.addUser(name.length >= 3 ? name : `${name}_user`);
    env.svc.users.update(a.id, { musicRequests: mode });
    if (p.grant !== false) {
      env.svc.libraries.setGrant({ libraryId: lib.id, userId: a.id, role: p.role ?? "listener" });
    }
    return { ...a, cookie: await env.cookieFor(a) };
  }
  const adminCookie = await env.cookieFor(admin);

  /** Put an album in the SoundBucket library with a release-group MBID. */
  function seedInLibrary(a: FakeAlbum, withMbid = true) {
    const s = seedAlbum(env, {
      libraryId: lib.id,
      title: a.title,
      albumArtist: a.artist,
      year: a.year,
      tracks: [{ title: "One" }, { title: "Two" }],
    });
    if (withMbid) {
      env.opened.db.run(
        sql`UPDATE albums SET mbid_release_group = ${a.mbid} WHERE item_id = ${s.albumId}`,
      );
    }
    return s;
  }

  return {
    ...env,
    fake,
    cfg,
    lib,
    admin: { ...admin, cookie: adminCookie },
    member,
    seedInLibrary,
    service: () => service,
    client: () => client,
    scanCalls,
    serviceLogs,
    /** Advance the follow-up timer clock by `ms`, running every timer that comes due, in order. */
    fireTimers(ms: number) {
      const until = timerNow + ms;
      for (;;) {
        timerQueue.sort((a, b) => a.at - b.at);
        const next = timerQueue[0];
        if (!next || next.at > until) break;
        timerQueue.shift();
        timerNow = next.at;
        next.fn();
      }
      timerNow = until;
    },
    pendingTimers: () => timerQueue.length,
    holdScans(v: boolean) {
      hold = v;
      if (!v) for (const r of waiting.splice(0)) r();
    },
    releaseScans() {
      for (const r of waiting.splice(0)) r();
    },
    rows: () =>
      env.opened.sqlite.prepare("SELECT * FROM music_requests ORDER BY id").all() as Record<
        string,
        unknown
      >[],
    async close() {
      await fake.stop();
      await env.cleanup();
    },
  };
}

export type LidarrEnv = Awaited<ReturnType<typeof makeLidarrEnv>>;
