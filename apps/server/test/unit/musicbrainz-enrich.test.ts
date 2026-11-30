import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { startApp } from "../../src/app.js";
import { ConfigError, loadConfig } from "../../src/config.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { ConsecutiveFailures, MinIntervalLimiter } from "../../src/lib/ratelimit-min-interval.js";
import { createMetrics } from "../../src/metrics.js";
import { artPath } from "../../src/scan/covers.js";
import { MbHttp, MusicBrainzEnricher, RequestError } from "../../src/scan/musicbrainz.js";
import { type AuthEnv, makeAuthEnv } from "../helpers/auth-env.js";

interface Hit {
  url: string;
  ua: string | undefined;
}
type Reply = { status: number; body?: unknown; headers?: Record<string, string>; raw?: Buffer };

let server: Server;
let base: string;
let hits: Hit[] = [];
let handler: (req: IncomingMessage) => Reply = () => ({ status: 404 });
let jpeg: Buffer;
let workDir: string;

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "sb-mb-"));
  const r = spawnSync("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-nostdin",
    "-f",
    "lavfi",
    "-i",
    "color=c=green:s=500x500",
    "-frames:v",
    "1",
    join(workDir, "c.jpg"),
  ]);
  if (r.status !== 0) throw new Error("ffmpeg failed");
  jpeg = readFileSync(join(workDir, "c.jpg"));
  server = createServer((req, res) => {
    hits.push({ url: req.url ?? "", ua: req.headers["user-agent"] });
    const r = handler(req);
    res.statusCode = r.status;
    for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
    if (r.raw) {
      res.setHeader("content-type", "image/jpeg");
      res.end(r.raw);
    } else if (r.body !== undefined) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(r.body));
    } else res.end();
  });
  await new Promise<void>((r2) => server.listen(0, "127.0.0.1", r2));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  rmSync(workDir, { recursive: true, force: true });
});

const envs: AuthEnv[] = [];
afterEach(() => {
  hits = [];
  handler = () => ({ status: 404 });
  for (const e of envs.splice(0)) e.cleanup();
});

const CONTACT = "ops@example.test";
const MB_A = "11111111-1111-4111-8111-111111111111";
const RG_A = "22222222-2222-4222-8222-222222222222";
const ART_A = "33333333-3333-4333-8333-333333333333";

interface SeedOpts {
  title?: string;
  artist?: string;
  tracks?: number;
  year?: number | null;
  type?: string | null;
  mbidRelease?: string | null;
  mbidReleaseGroup?: string | null;
  withCover?: boolean;
}

function setup() {
  const env = makeAuthEnv();
  envs.push(env);
  const lib = env.svc.libraries.create({ name: "Music", kind: "music", prefix: "m/" });
  const sqlite = env.opened.sqlite;
  const seed = (o: SeedOpts = {}) => {
    const id = randomUUID();
    const title = o.title ?? "Moon";
    const artistName = o.artist ?? "Pink Floyd";
    const artistId = randomUUID();
    const norm = artistName.toLowerCase();
    sqlite
      .prepare(
        "INSERT OR IGNORE INTO artists (id, library_id, name, norm_name, sort_name, created_at) VALUES (?,?,?,?,?,1)",
      )
      .run(artistId, lib.id, artistName, norm, norm);
    const aid = (
      sqlite
        .prepare("SELECT id FROM artists WHERE library_id = ? AND norm_name = ?")
        .get(lib.id, norm) as {
        id: string;
      }
    ).id;
    let coverId: string | null = null;
    if (o.withCover) {
      coverId = randomUUID();
      sqlite
        .prepare(
          "INSERT INTO art (id, hash, source, width, height, created_at) VALUES (?,?,?,?,?,1)",
        )
        .run(coverId, `h${id}`, "folder", 10, 10);
    }
    sqlite
      .prepare(
        "INSERT INTO items (id, library_id, kind, source_key, title, sort_title, cover_art_id, duration_ms, fingerprint, added_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        lib.id,
        "album",
        `m/${id}/`,
        title,
        title.toLowerCase(),
        coverId,
        1000,
        "fp",
        env.clock.t,
        env.clock.t,
      );
    sqlite
      .prepare(
        "INSERT INTO albums (item_id, album_artist_id, year, type, mbid_release, mbid_release_group, mb_status) VALUES (?,?,?,?,?,?, 'pending')",
      )
      .run(
        id,
        aid,
        o.year ?? null,
        o.type ?? null,
        o.mbidRelease ?? null,
        o.mbidReleaseGroup ?? null,
      );
    for (let i = 0; i < (o.tracks ?? 3); i++) {
      const fid = randomUUID();
      sqlite
        .prepare(
          "INSERT INTO files (id, library_id, key, etag, size, probe_status, first_seen_at) VALUES (?,?,?,?,?,'ok',1)",
        )
        .run(fid, lib.id, `m/${id}/${i}.mp3`, `e${i}`, 10);
      sqlite
        .prepare(
          "INSERT INTO tracks (id, library_id, album_item_id, file_id, disc, number, title, sort_title, duration_ms, added_at) VALUES (?,?,?,?,1,?,?,?,1000,1)",
        )
        .run(randomUUID(), lib.id, id, fid, i + 1, `T${i}`, `t${i}`);
    }
    return id;
  };
  const row = (id: string) =>
    sqlite
      .prepare(
        "SELECT i.title, i.cover_art_id, al.year, al.type, al.mbid_release, al.mbid_release_group, al.mb_status, al.mb_attempted_at, al.metadata_source, ar.name AS artist, ar.mbid AS artist_mbid, al.mb_genres FROM items i JOIN albums al ON al.item_id = i.id JOIN artists ar ON ar.id = al.album_artist_id WHERE i.id = ?",
      )
      .get(id) as Record<string, unknown>;

  const fake = { t: 1_000_000 };
  const starts: number[] = [];
  const metrics = createMetrics({ version: "test", dbPath: join(workDir, "x.db") });
  const failures = new ConsecutiveFailures(3);
  const limiter = new MinIntervalLimiter({
    minMs: 1100,
    now: () => fake.t,
    sleep: async (ms) => {
      fake.t += ms;
    },
  });
  const artDir = mkdtempSync(join(tmpdir(), "sb-mbart-"));
  mkdirSync(artDir, { recursive: true });
  const nowRef = { t: env.clock.t };
  const http = new MbHttp({
    userAgent: `SoundBucket/test ( ${CONTACT} )`,
    limiter,
    metrics,
    failures,
    now: () => fake.t,
    fetch: (input, init) => {
      starts.push(fake.t);
      return fetch(input, init);
    },
  });
  const enricher = () =>
    new MusicBrainzEnricher({
      db: env.opened.db,
      http,
      failures,
      urls: { musicbrainz: `${base}/ws/2`, coverart: `${base}/caa` },
      batch: 15,
      covers: { ffmpegPath: "ffmpeg", timeoutMs: 30_000, artDir, userAgent: "SoundBucket/test" },
      logger: createSilentLogger(),
      metrics,
      now: () => nowRef.t,
    });
  return {
    env,
    lib,
    seed,
    row,
    starts,
    metrics,
    failures,
    limiter,
    enricher,
    artDir,
    nowRef,
    fake,
  };
}

const release = (over: Record<string, unknown> = {}) => ({
  id: MB_A,
  score: 100,
  title: "Moon",
  date: "1973-03-01",
  "track-count": 3,
  "artist-credit": [{ name: "Pink Floyd", artist: { id: ART_A, name: "Pink Floyd" } }],
  "release-group": { id: RG_A, "primary-type": "Album" },
  ...over,
});

describe("configuration gate", () => {
  it("is off by default and refuses to start enabled without a contact", () => {
    const env = {
      SB_S3_ENDPOINT: "http://127.0.0.1:9",
      SB_S3_BUCKET: "media",
      SB_S3_ACCESS_KEY_ID: "x",
      SB_S3_SECRET_ACCESS_KEY: "y",
      SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
      SB_PUBLIC_URL: "https://sb.example.test",
    };
    expect(loadConfig(env).musicbrainz.enabled).toBe(false);
    expect(() => loadConfig({ ...env, SB_MUSICBRAINZ_ENABLED: "true" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...env, SB_MUSICBRAINZ_ENABLED: "true" })).toThrow(
      /SB_MUSICBRAINZ_CONTACT/,
    );
    const ok = loadConfig({
      ...env,
      SB_MUSICBRAINZ_ENABLED: "true",
      SB_MUSICBRAINZ_CONTACT: CONTACT,
    });
    expect(ok.musicbrainz).toMatchObject({ enabled: true, batch: 15, cron: "*/10 * * * *" });
  });

  it("makes no request when disabled, and startApp fails when enabled without a contact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-mbapp-"));
    const baseEnv = {
      SB_DATA_DIR: join(dir, "data"),
      SB_HOST: "127.0.0.1",
      SB_PORT: String(
        await new Promise<number>((resolve) => {
          const s = createServer();
          s.listen(0, "127.0.0.1", () => {
            const { port } = s.address() as { port: number };
            s.close(() => resolve(port));
          });
        }),
      ),
      SB_S3_ENDPOINT: "http://127.0.0.1:9",
      SB_S3_BUCKET: "media",
      SB_S3_ACCESS_KEY_ID: "x",
      SB_S3_SECRET_ACCESS_KEY: "y",
      SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
      SB_PUBLIC_URL: "https://sb.example.test",
      SB_BACKUP_TARGET: "local",
      SB_SCAN_ON_START: "false",
      SB_MUSICBRAINZ_URL: `${base}/ws/2`,
      SB_COVERART_URL: `${base}/caa`,
      SB_MUSICBRAINZ_CRON: "* * * * * *",
    };
    const spy = vi.spyOn(globalThis, "fetch");
    try {
      const app = await startApp({
        logger: createSilentLogger(),
        probe: async () => ({ ok: true, detail: "fake" }),
        catchUpDelayMs: 3_600_000,
        env: baseEnv,
      });
      await new Promise((r) => setTimeout(r, 2500)); // longer than a one-second cron would take
      await app.stop();
      expect(hits).toHaveLength(0);
      expect(spy).not.toHaveBeenCalled();
      await expect(
        startApp({
          logger: createSilentLogger(),
          probe: async () => ({ ok: true, detail: "fake" }),
          env: { ...baseEnv, SB_DATA_DIR: join(dir, "d2"), SB_MUSICBRAINZ_ENABLED: "true" },
        }),
      ).rejects.toThrow(/SB_MUSICBRAINZ_CONTACT/);
    } finally {
      spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("enrichment pass", () => {
  it("fills only empty fields, sends the User-Agent, spaces requests, and sets a caa cover", async () => {
    const t = setup();
    const id = t.seed();
    handler = (req) => {
      if (req.url?.startsWith("/ws/2/release?query="))
        return { status: 200, body: { releases: [release()] } };
      if (req.url === `/caa/release/${MB_A}/front-500`) return { status: 200, raw: jpeg };
      return { status: 404 };
    };
    const res = await t.enricher().runPass();
    expect(res).toMatchObject({ processed: 1, matched: 1, stopped: null });
    const r = t.row(id);
    expect(r).toMatchObject({
      title: "Moon",
      artist: "Pink Floyd",
      year: 1973,
      type: "album",
      mbid_release: MB_A,
      mbid_release_group: RG_A,
      artist_mbid: ART_A,
      mb_status: "matched",
      metadata_source: "musicbrainz",
    });
    const art = t.env.opened.sqlite
      .prepare(
        "SELECT a.hash, a.source FROM art a JOIN items i ON i.cover_art_id = a.id WHERE i.id = ?",
      )
      .get(id) as { hash: string; source: string };
    expect(art.source).toBe("caa");
    expect(readFileSync(artPath(t.artDir, art.hash, "full")).length).toBeGreaterThan(0);
    expect(readFileSync(artPath(t.artDir, art.hash, "thumb")).length).toBeGreaterThan(0);
    expect(hits.map((h) => h.ua)).toEqual([
      `SoundBucket/test ( ${CONTACT} )`,
      `SoundBucket/test ( ${CONTACT} )`,
      `SoundBucket/test ( ${CONTACT} )`,
      `SoundBucket/test ( ${CONTACT} )`,
    ]);
    expect(hits[0]?.url).toContain("%22Moon%22"); // data, escaped, quoted
    expect(t.starts).toHaveLength(4);
    expect((t.starts[1] as number) - (t.starts[0] as number)).toBeGreaterThanOrEqual(1000);
    const text = await t.metrics.registry.metrics();
    expect(text).toContain('sb_musicbrainz_requests_total{host="musicbrainz",outcome="ok"} 1');
    expect(text).toContain('sb_musicbrainz_requests_total{host="coverart",outcome="ok"} 1');
    expect(text).toContain('sb_musicbrainz_albums_total{result="matched"} 1');
  });

  it("never overwrites existing values or an existing cover", async () => {
    const t = setup();
    const id = t.seed({ year: 2001, type: "ep", withCover: true, mbidRelease: null });
    t.env.opened.sqlite.prepare("UPDATE artists SET mbid = 'keep' WHERE name = 'Pink Floyd'").run();
    handler = (req) =>
      req.url?.startsWith("/ws/2/release?query=")
        ? { status: 200, body: { releases: [release()] } }
        : { status: 404 };
    await t.enricher().runPass();
    expect(t.row(id)).toMatchObject({
      title: "Moon",
      year: 2001,
      type: "ep",
      artist_mbid: "keep",
      mbid_release: MB_A, // empty before: filled
    });
    // No cover request: the album already had one.
    expect(hits.some((h) => h.url.startsWith("/caa/"))).toBe(false);
    const cover = t.env.opened.sqlite
      .prepare("SELECT a.source FROM art a JOIN items i ON i.cover_art_id = a.id WHERE i.id = ?")
      .get(id) as { source: string };
    expect(cover.source).toBe("folder");
  });

  it("treats an ambiguous search as nomatch and fills nothing", async () => {
    const t = setup();
    const id = t.seed();
    handler = () => ({
      status: 200,
      body: {
        releases: [
          release(),
          release({
            id: "44444444-4444-4444-8444-444444444444",
            "release-group": { id: "55555555-5555-4555-8555-555555555555" },
          }),
        ],
      },
    });
    const res = await t.enricher().runPass();
    expect(res.nomatch).toBe(1);
    expect(t.row(id)).toMatchObject({
      mb_status: "nomatch",
      year: null,
      type: null,
      metadata_source: "scan",
    });
  });

  it("a 404 cover is not an error", async () => {
    const t = setup();
    const id = t.seed();
    handler = (req) =>
      req.url?.startsWith("/ws/2/release?query=")
        ? { status: 200, body: { releases: [release()] } }
        : { status: 404 };
    const res = await t.enricher().runPass();
    expect(res).toMatchObject({ matched: 1, error: 0 });
    expect(t.row(id).cover_art_id).toBeNull();
    expect(await t.metrics.registry.metrics()).toContain('outcome="not_found"');
  });

  it("an album with an embedded release id skips the search", async () => {
    const t = setup();
    t.seed({ mbidRelease: MB_A });
    handler = (req) =>
      req.url?.startsWith(`/ws/2/release/${MB_A}?`)
        ? { status: 200, body: release() }
        : { status: 404 };
    await t.enricher().runPass();
    expect(hits.some((h) => h.url.includes("query="))).toBe(false);
    expect(hits[0]?.url).toContain(
      `/ws/2/release/${MB_A}?inc=release-groups+artist-credits&fmt=json`,
    );
  });

  it("a 503 that persists through the retries stops the pass and leaves albums pending; the next pass honours the wait", async () => {
    const t = setup();
    const a = t.seed({ title: "A" });
    const b = t.seed({ title: "B" });
    handler = () => ({ status: 503, headers: { "retry-after": "5" } });
    const e = t.enricher();
    const res = await e.runPass();
    expect(res.stopped).toBe("throttled");
    expect(res.processed).toBe(0);
    expect(t.row(a).mb_status).toBe("pending");
    expect(t.row(b).mb_status).toBe("pending");
    expect(hits).toHaveLength(4); // the first try plus three retries
    const before = t.fake.t;
    handler = (req) =>
      req.url?.startsWith("/ws/2/release?query=")
        ? { status: 200, body: { releases: [] } }
        : { status: 404 };
    const again = await e.runPass();
    expect(again.processed).toBe(2);
    expect(t.fake.t - before).toBeGreaterThanOrEqual(5000);
    expect(t.row(a).mb_status).toBe("nomatch");
  });

  it("a busy 503 with Retry-After: 0 is retried after a backoff and the pass carries on", async () => {
    const t = setup();
    const a = t.seed({ title: "A" });
    let busy = 1;
    handler = (req) => {
      if (busy-- > 0) return { status: 503, headers: { "retry-after": "0" } };
      return req.url?.startsWith("/ws/2/release?query=")
        ? { status: 200, body: { releases: [] } }
        : { status: 404 };
    };
    const before = t.fake.t;
    const res = await t.enricher().runPass();
    expect(res).toMatchObject({ processed: 1, nomatch: 1, stopped: null });
    expect(t.row(a).mb_status).toBe("nomatch");
    expect(t.fake.t - before).toBeGreaterThanOrEqual(3000);
    expect(await t.metrics.registry.metrics()).toContain('outcome="throttled"');
  });

  it("three failures in a row trip the breaker", async () => {
    const t = setup();
    const ids = [1, 2, 3, 4, 5].map((n) => t.seed({ title: `Album ${n}` }));
    handler = () => ({ status: 500 });
    const res = await t.enricher().runPass();
    expect(res).toMatchObject({ processed: 3, error: 3, stopped: "breaker" });
    expect(hits).toHaveLength(3);
    expect(ids.filter((i) => t.row(i).mb_status === "pending")).toHaveLength(2);
  });

  describe("genres", () => {
    type T = ReturnType<typeof setup>;
    /** Track title -> genre names, in order, for the album. */
    const genresOf = (t: T, album: string): Record<string, string[]> => {
      const rows = t.env.opened.sqlite
        .prepare(
          "SELECT tr.title AS title, g.name AS name FROM tracks tr LEFT JOIN track_genres tg ON tg.track_id = tr.id LEFT JOIN genres g ON g.id = tg.genre_id WHERE tr.album_item_id = ? ORDER BY tr.number, tg.idx",
        )
        .all(album) as { title: string; name: string | null }[];
      const out: Record<string, string[]> = {};
      for (const r of rows) {
        const list = out[r.title] ?? [];
        out[r.title] = list;
        if (r.name) list.push(r.name);
      }
      return out;
    };
    /** Give a track tag genres (as a scan would). */
    const tag = (t: T, album: string, title: string, names: string[]) => {
      const sq = t.env.opened.sqlite;
      const tr = sq
        .prepare("SELECT id FROM tracks WHERE album_item_id = ? AND title = ?")
        .get(album, title) as { id: string };
      names.forEach((n, idx) => {
        const gid = randomUUID();
        sq.prepare("INSERT INTO genres (id, library_id, name, norm_name) VALUES (?,?,?,?)").run(
          gid,
          t.lib.id,
          n,
          n.toLowerCase(),
        );
        sq.prepare("INSERT INTO track_genres (track_id, genre_id, idx) VALUES (?,?,?)").run(
          tr.id,
          gid,
          idx,
        );
      });
      sq.prepare("UPDATE tracks SET has_tag_genres = 1 WHERE id = ?").run(tr.id);
    };
    const mbGenres = (t: T, id: string) => {
      const g = t.row(id).mb_genres as string | null;
      return g === null ? null : (JSON.parse(g) as string[]);
    };
    const rgBody = (genres: unknown[]) => ({
      id: RG_A,
      "primary-type": "Album",
      "first-release-date": "1973-03-01",
      "artist-credit": [{ name: "Pink Floyd", artist: { id: ART_A, name: "Pink Floyd" } }],
      genres,
    });
    const GENRES = [
      { name: "progressive rock", count: 5 },
      { name: "rock", count: 9 },
      { name: "nothing", count: 0 },
    ];

    it("fills mb_genres and the untagged tracks from the release group; tagged tracks are untouched", async () => {
      const t = setup();
      const id = t.seed({ mbidReleaseGroup: RG_A });
      tag(t, id, "T1", ["Jazz"]);
      handler = (req) =>
        req.url?.startsWith(`/ws/2/release-group/${RG_A}`)
          ? { status: 200, body: rgBody(GENRES) }
          : { status: 404 };
      const res = await t.enricher().runPass();
      expect(res).toMatchObject({ processed: 1, matched: 1 });
      expect(hits[0]?.url).toBe(`/ws/2/release-group/${RG_A}?inc=artist-credits+genres&fmt=json`);
      expect(mbGenres(t, id)).toEqual(["Rock", "Progressive Rock"]);
      expect(genresOf(t, id)).toEqual({
        T0: ["Rock", "Progressive Rock"],
        T1: ["Jazz"],
        T2: ["Rock", "Progressive Rock"],
      });
      const text = await t.metrics.registry.metrics();
      expect(text).toContain('sb_musicbrainz_genres_total{source="release_group"} 1');
    });

    it("asks for the release group's genres separately after a search match, then falls back to the artist", async () => {
      const t = setup();
      const id = t.seed();
      handler = (req) => {
        if (req.url?.startsWith("/ws/2/release?query="))
          return { status: 200, body: { releases: [release()] } };
        if (req.url === `/ws/2/release-group/${RG_A}?inc=genres&fmt=json`)
          return { status: 200, body: { genres: [] } };
        if (req.url === `/ws/2/artist/${ART_A}?inc=genres&fmt=json`)
          return { status: 200, body: { genres: [{ name: "r&b", count: 2 }] } };
        return { status: 404 };
      };
      await t.enricher().runPass();
      expect(mbGenres(t, id)).toEqual(["R&B"]);
      expect(genresOf(t, id).T0).toEqual(["R&B"]);
      const text = await t.metrics.registry.metrics();
      expect(text).toContain('sb_musicbrainz_genres_total{source="artist"} 1');
    });

    it("stores [] when neither the release group nor the artist has genres", async () => {
      const t = setup();
      const id = t.seed({ mbidReleaseGroup: RG_A });
      handler = (req) =>
        req.url?.startsWith(`/ws/2/release-group/${RG_A}`)
          ? { status: 200, body: rgBody([]) }
          : { status: 200, body: { genres: [] } };
      await t.enricher().runPass();
      expect(mbGenres(t, id)).toEqual([]);
      expect(genresOf(t, id).T0).toEqual([]);
      expect(t.row(id).mb_status).toBe("matched");
      const text = await t.metrics.registry.metrics();
      expect(text).toContain('sb_musicbrainz_genres_total{source="none"} 1');
    });

    it("keeps the match when the genre fetch fails, leaves NULL, and the catch-up pass retries", async () => {
      const t = setup();
      const id = t.seed();
      handler = (req) => {
        if (req.url?.startsWith("/ws/2/release?query="))
          return { status: 200, body: { releases: [release()] } };
        if (req.url?.startsWith(`/ws/2/release-group/${RG_A}?inc=genres`)) return { status: 500 };
        return { status: 404 };
      };
      const res = await t.enricher().runPass();
      expect(res).toMatchObject({ matched: 1, error: 0, stopped: null });
      expect(t.row(id)).toMatchObject({ mb_status: "matched", year: 1973, mb_genres: null });
      expect(await t.metrics.registry.metrics()).toContain(
        'sb_musicbrainz_genres_total{source="error"} 1',
      );
      // Retried as a genres-only pass: no search, only the genre calls.
      hits = [];
      handler = (req) =>
        req.url?.startsWith(`/ws/2/release-group/${RG_A}?inc=genres`)
          ? { status: 200, body: { genres: GENRES } }
          : { status: 404 };
      const again = await t.enricher().runPass();
      expect(again.processed).toBe(1);
      expect(hits.map((h) => h.url)).toEqual([`/ws/2/release-group/${RG_A}?inc=genres&fmt=json`]);
      expect(mbGenres(t, id)).toEqual(["Rock", "Progressive Rock"]);
      expect(genresOf(t, id).T1).toEqual(["Rock", "Progressive Rock"]);
      expect(t.row(id).mb_status).toBe("matched");
    });

    it("catches up albums matched before genres existed, after pending ones; no release group stores []", async () => {
      const t = setup();
      const old = t.seed({ title: "Old", mbidReleaseGroup: RG_A });
      const bare = t.seed({ title: "Bare" });
      const fresh = t.seed({ title: "Fresh" });
      t.env.opened.sqlite
        .prepare("UPDATE albums SET mb_status = 'matched' WHERE item_id IN (?, ?)")
        .run(old, bare);
      handler = (req) => {
        if (req.url?.startsWith("/ws/2/release?query="))
          return { status: 200, body: { releases: [] } };
        if (req.url?.startsWith(`/ws/2/release-group/${RG_A}?inc=genres`))
          return { status: 200, body: { genres: GENRES } };
        return { status: 404 };
      };
      const res = await t.enricher().runPass();
      expect(res.processed).toBe(3);
      expect(hits[0]?.url).toContain("/ws/2/release?query="); // the pending album goes first
      expect(t.row(fresh).mb_status).toBe("nomatch");
      expect(mbGenres(t, old)).toEqual(["Rock", "Progressive Rock"]);
      expect(genresOf(t, old).T0).toEqual(["Rock", "Progressive Rock"]);
      expect(mbGenres(t, bare)).toEqual([]);
      expect(hits).toHaveLength(2);
      expect((await t.enricher().runPass()).processed).toBe(0);
    });

    it("uses the stored artist mbid in the catch-up pass when the release group has none", async () => {
      const t = setup();
      const id = t.seed({ mbidReleaseGroup: RG_A });
      t.env.opened.sqlite.prepare("UPDATE albums SET mb_status = 'matched'").run();
      t.env.opened.sqlite.prepare("UPDATE artists SET mbid = ?").run(ART_A);
      handler = (req) =>
        req.url?.startsWith("/ws/2/artist/")
          ? { status: 200, body: { genres: [{ name: "idm", count: 1 }] } }
          : { status: 200, body: { genres: [] } };
      await t.enricher().runPass();
      expect(mbGenres(t, id)).toEqual(["IDM"]);
    });

    it("stops the pass on throttling and leaves mb_genres NULL", async () => {
      const t = setup();
      const id = t.seed({ mbidReleaseGroup: RG_A });
      t.env.opened.sqlite.prepare("UPDATE albums SET mb_status = 'matched'").run();
      handler = () => ({ status: 429, headers: { "retry-after": "5" } });
      const res = await t.enricher().runPass();
      expect(res).toMatchObject({ processed: 0, stopped: "throttled" });
      expect(mbGenres(t, id)).toBeNull();
    });

    it("writes nothing when a scan rewrote the album during the pass", async () => {
      const t = setup();
      const id = t.seed({ mbidReleaseGroup: RG_A });
      handler = (req) => {
        t.env.opened.sqlite
          .prepare("UPDATE items SET updated_at = updated_at + 1 WHERE id = ?")
          .run(id);
        return req.url?.startsWith(`/ws/2/release-group/${RG_A}`)
          ? { status: 200, body: rgBody(GENRES) }
          : { status: 404 };
      };
      await t.enricher().runPass();
      expect(mbGenres(t, id)).toBeNull();
      expect(genresOf(t, id).T0).toEqual([]);
      expect(t.row(id).mb_status).toBe("pending");
    });

    it("removes genres no track uses any more", async () => {
      const t = setup();
      const id = t.seed({ mbidReleaseGroup: RG_A });
      t.env.opened.sqlite.prepare("UPDATE albums SET mb_status = 'matched'").run();
      handler = () => ({ status: 200, body: { genres: [{ name: "folk", count: 1 }] } });
      await t.enricher().runPass();
      t.env.opened.sqlite.prepare("UPDATE albums SET mb_genres = NULL").run();
      handler = () => ({ status: 200, body: { genres: [{ name: "soul", count: 1 }] } });
      await t.enricher().runPass();
      const names = t.env.opened.sqlite.prepare("SELECT name FROM genres").all();
      expect(names).toEqual([{ name: "Soul" }]);
      expect(genresOf(t, id).T0).toEqual(["Soul"]);
    });
  });

  it("keeps its state across a restart: matched stays, errors retry after 7 days, nomatch after 30", async () => {
    const t = setup();
    const ok = t.seed({ title: "Ok" });
    const bad = t.seed({ title: "Bad" });
    const none = t.seed({ title: "None" });
    t.env.opened.sqlite
      .prepare(
        "UPDATE albums SET mb_status = 'matched', mb_genres = '[]', mb_attempted_at = ? WHERE item_id = ?",
      )
      .run(t.nowRef.t, ok);
    t.env.opened.sqlite
      .prepare("UPDATE albums SET mb_status = 'error', mb_attempted_at = ? WHERE item_id = ?")
      .run(t.nowRef.t, bad);
    t.env.opened.sqlite
      .prepare("UPDATE albums SET mb_status = 'nomatch', mb_attempted_at = ? WHERE item_id = ?")
      .run(t.nowRef.t, none);
    handler = () => ({ status: 200, body: { releases: [] } });
    // A "restarted" enricher: same DB, no memory.
    expect((await t.enricher().runPass()).processed).toBe(0);
    t.nowRef.t += 8 * 86_400_000;
    expect((await t.enricher().runPass()).processed).toBe(1); // only the error one
    t.nowRef.t += 31 * 86_400_000;
    expect((await t.enricher().runPass()).processed).toBeGreaterThanOrEqual(1); // nomatch retried
    expect(t.row(ok).mb_status).toBe("matched");
    expect(hits.every((h) => !h.url.includes("Ok"))).toBe(true);
  });

  it("never builds a URL from an invalid id (tags or the remote response)", async () => {
    const t = setup();
    t.seed({ mbidRelease: "..", mbidReleaseGroup: "?x=1" });
    handler = (req) =>
      req.url?.startsWith("/ws/2/release?query=")
        ? {
            status: 200,
            body: {
              releases: [
                release({ id: MB_A, "release-group": { id: "../evil", "primary-type": "Album" } }),
              ],
            },
          }
        : { status: 404 };
    await t.enricher().runPass();
    expect(hits.some((h) => h.url.includes("..") && !h.url.includes("query="))).toBe(false);
    expect(hits.some((h) => h.url.includes("?x=1") || h.url.includes("evil"))).toBe(false);
    // The valid release id from the search is still used for the cover.
    expect(hits.some((h) => h.url === `/caa/release/${MB_A}/front-500`)).toBe(true);
    const r = t.env.opened.sqlite.prepare("SELECT mbid_release_group FROM albums").get() as {
      mbid_release_group: string | null;
    };
    expect(r.mbid_release_group).not.toBe("../evil");
  });

  it("does not overwrite an album that a scan rewrote while the lookup was in flight", async () => {
    const t = setup();
    const id = t.seed();
    handler = (req) => {
      // The scan rewrites the album (and sets it pending again) during the HTTP round trip.
      t.env.opened.sqlite
        .prepare("UPDATE items SET updated_at = updated_at + 1 WHERE id = ?")
        .run(id);
      return req.url?.startsWith("/ws/2/release?query=")
        ? { status: 200, body: { releases: [] } }
        : { status: 404 };
    };
    await t.enricher().runPass();
    expect(t.row(id).mb_status).toBe("pending");
  });

  it("exports the pending gauge input through the metrics registry", async () => {
    const t = setup();
    t.seed();
    t.metrics.setMusicStats(() => ({ tracks: [], pending: 1, playlists: 0 }));
    const text = await t.metrics.registry.metrics();
    expect(text).toContain("sb_musicbrainz_pending 1");
    expect(text).toContain("sb_playlists 0");
  });
});

describe("outbound rules", () => {
  const mk = (fetchSpy: typeof fetch) =>
    new MbHttp({
      userAgent: "SoundBucket/test ( x )",
      limiter: new MinIntervalLimiter({ minMs: 0 }),
      metrics: createMetrics({ version: "t", dbPath: join(tmpdir(), "u.db") }),
      failures: new ConsecutiveFailures(3),
      now: Date.now,
      fetch: fetchSpy,
    });

  it("requires https unless the host is loopback", async () => {
    const spy = vi.fn() as unknown as typeof fetch;
    await expect(mk(spy).json("musicbrainz", "http://example.com/ws/2/release/x")).rejects.toThrow(
      RequestError,
    );
    expect(spy).not.toHaveBeenCalled();
  });

  const redirecting = (location: string) => {
    const spy = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }))
      .mockResolvedValue(new Response("{}", { status: 200 }));
    return spy as unknown as typeof fetch & ReturnType<typeof vi.fn>;
  };

  it("refuses a redirect to another host, loopback or a private address", async () => {
    for (const to of [
      "http://127.0.0.1:9/x",
      "https://10.0.0.5/x",
      "https://internal.example.test/x",
      "https://evilarchive.org/x",
    ]) {
      const spy = redirecting(to);
      await expect(
        mk(spy).json("coverart", "https://coverartarchive.org/release/a"),
      ).rejects.toThrow(RequestError);
      expect(spy).toHaveBeenCalledTimes(1);
    }
    // MusicBrainz has no storage host: archive.org is not allowed for it.
    const mb = redirecting("https://ia800.us.archive.org/x");
    await expect(mk(mb).json("musicbrainz", "https://musicbrainz.org/ws/2/x")).rejects.toThrow(
      RequestError,
    );
  });

  it("follows a redirect to the same host or, for CAA, to archive.org storage", async () => {
    const same = redirecting("https://musicbrainz.org/ws/2/y");
    expect(await mk(same).json("musicbrainz", "https://musicbrainz.org/ws/2/x")).toEqual({});
    const caa = redirecting("https://ia800.us.archive.org/1/items/mbid/front-500.jpg");
    expect(await mk(caa).json("coverart", "https://coverartarchive.org/release/a")).toEqual({});
    expect(caa).toHaveBeenCalledTimes(2);
  });

  it("takes a limiter slot for the redirect hop too", async () => {
    const limiter = new MinIntervalLimiter({ minMs: 0 });
    const acquire = vi.spyOn(limiter, "acquire");
    const http = new MbHttp({
      userAgent: "SoundBucket/test ( x )",
      limiter,
      metrics: createMetrics({ version: "t", dbPath: join(tmpdir(), "u.db") }),
      failures: new ConsecutiveFailures(3),
      now: Date.now,
      fetch: redirecting("https://musicbrainz.org/ws/2/y"),
    });
    await http.json("musicbrainz", "https://musicbrainz.org/ws/2/x");
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it("follows at most one redirect", async () => {
    handler = (req) => {
      if (req.url === "/one") return { status: 302, headers: { location: "/two" } };
      if (req.url === "/two") return { status: 302, headers: { location: "/three" } };
      if (req.url === "/direct") return { status: 302, headers: { location: "/ok" } };
      return { status: 200, body: { fine: true } };
    };
    const http = mk(fetch);
    await expect(http.json("musicbrainz", `${base}/one`)).rejects.toThrow(RequestError);
    expect(hits.map((h) => h.url)).toEqual(["/one", "/two"]);
    hits = [];
    expect(await http.json("coverart", `${base}/direct`)).toEqual({ fine: true });
  });
});
