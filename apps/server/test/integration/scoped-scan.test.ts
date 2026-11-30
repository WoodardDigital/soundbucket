import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { MinioContainer, type StartedMinioContainer } from "@testcontainers/minio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type OpenedDb, openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createMetrics } from "../../src/metrics.js";
import type { ProbeOutcome } from "../../src/scan/probe.js";
import {
  LibraryScanner,
  type ScanLibrary,
  type ScannerStore,
  type ScanOptions,
} from "../../src/scan/scanner.js";
import { ScanService } from "../../src/scan/service.js";
import { MusicScanner } from "../../src/scan/strategy-music.js";
import type { StoreRegistry } from "../../src/storage/registry.js";
import { createS3Client, ObjectStore } from "../../src/storage/s3.js";
import { type Fixtures, makeFixtures } from "../helpers/media-fixtures.js";
import { type MusicFixtures, makeMusicFixtures } from "../helpers/music-fixtures.js";

const HOUR = 3_600_000;
let container: StartedMinioContainer | undefined;
let admin: S3Client;
let fx: Fixtures;
let mfx: MusicFixtures;
let client: S3Client;
const dirs: string[] = [];
const opens: OpenedDb[] = [];

beforeAll(async () => {
  container = await new MinioContainer(
    process.env.SB_TEST_MINIO_IMAGE ?? "docker.io/chainguard/minio:latest",
  ).start();
  admin = new S3Client({
    endpoint: container.getConnectionUrl(),
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: container.getUsername(), secretAccessKey: container.getPassword() },
  });
  await admin.send(new CreateBucketCommand({ Bucket: "media" }));
  await admin.send(new CreateBucketCommand({ Bucket: "second" }));
  const d = mkdtempSync(join(tmpdir(), "sb-sfx-"));
  dirs.push(d);
  fx = makeFixtures(d);
  mfx = makeMusicFixtures(d);
  client = createS3Client(
    {
      endpoint: container.getConnectionUrl(),
      region: "us-east-1",
      bucket: "media",
      accessKeyId: container.getUsername(),
      secretAccessKey: container.getPassword(),
      forcePathStyle: true,
      readOnly: true,
    },
    { label: "media" },
  );
}, 300_000);

afterAll(async () => {
  for (const o of opens) o.close();
  await container?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const put = (key: string, body: Buffer, bucket = "media") =>
  admin.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }));
const del = (key: string, bucket = "media") =>
  admin.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));

// --- environment: a database, scanners over a registry, a scan service ------------------------------

interface EnvOpts {
  /** Synthetic probes (no ffprobe) for tests that only care about bookkeeping. */
  stubProbe?: boolean;
  graceMs?: number;
}

const stubOutcome = (key: string, music: boolean): ProbeOutcome => ({
  ok: true,
  result: {
    durationMs: 1000,
    bitrate: 64_000,
    codec: "mp3",
    sampleRate: 44_100,
    channels: 2,
    tags: music
      ? {
          title: basename(key).replace(/\.[^.]+$/, ""),
          artist: "Artist",
          album: basename(dirname(key)),
          track: "1",
        }
      : {},
    chapters: [],
    attachedPicStream: null,
  },
});

function makeEnv(opts: EnvOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sb-sscan-"));
  dirs.push(dir);
  const opened = openDatabase(join(dir, "t.db"));
  migrate(opened.db);
  opens.push(opened);
  const clock = { t: 1_700_000_000_000 };
  const metrics = createMetrics({ version: "test", dbPath: join(dir, "x.db") });
  const url = (container as StartedMinioContainer).getConnectionUrl();
  void url;
  const stores: Record<string, ObjectStore> = {
    media: new ObjectStore(client, "media", true),
    second: new ObjectStore(client, "second", true),
  };
  /** Tests flip this to make every listing fail. */
  const chaos = { failList: false };
  const wrap = (s: ObjectStore): ScannerStore =>
    new Proxy(s, {
      get(target, prop, recv) {
        if (prop === "list" && chaos.failList) {
          return () => {
            throw new Error("simulated listing failure");
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  const registry: StoreRegistry<ScannerStore> = {
    media: wrap(stores.media as ObjectStore),
    forBucket: (n) => wrap(stores[n] as ObjectStore),
    forLibrary: (l) => wrap(stores[l.bucket ?? "media"] as ObjectStore),
  };
  const calls: string[] = [];
  const deps = {
    db: opened.db,
    registry,
    settings: {
      probeConcurrency: 3,
      probeTimeoutMs: 60_000,
      missingGraceMs: opts.graceMs ?? 72 * HOUR,
      ffprobePath: "ffprobe",
      ffmpegPath: "ffmpeg",
      artDir: join(dir, "art"),
      version: "test",
    },
    logger: createSilentLogger(),
    metrics,
    now: () => clock.t,
  };
  const book = new LibraryScanner({
    ...deps,
    ...(opts.stubProbe
      ? {
          probeFile: async (k: string) => {
            calls.push(k);
            return stubOutcome(k, false);
          },
        }
      : {}),
  });
  const music = new MusicScanner({
    ...deps,
    ...(opts.stubProbe
      ? {
          probeFile: async (k: string) => {
            calls.push(k);
            return stubOutcome(k, true);
          },
        }
      : {}),
  });
  const svc = new ScanService({
    db: opened.db,
    scanner: book,
    musicScanner: music,
    logger: createSilentLogger(),
    metrics,
    now: () => clock.t,
  });
  const rows = <T>(sql: string, ...args: unknown[]) =>
    opened.sqlite.prepare(sql).all(...args) as T[];
  const addLib = (
    name: string,
    kind: "book" | "music",
    prefix: string,
    bucket: string | null = null,
  ): ScanLibrary => {
    const id = randomUUID();
    opened.sqlite
      .prepare(
        "INSERT INTO libraries (id, name, kind, prefix, bucket, created_at, updated_at) VALUES (?,?,?,?,?,1,1)",
      )
      .run(id, name, kind, prefix, bucket);
    return { id, name, kind, prefix, bucket };
  };
  const scan = (lib: ScanLibrary, o: Partial<ScanOptions> = {}) =>
    (lib.kind === "music" ? music : book).scan(lib, {
      runId: "r",
      full: false,
      force: false,
      ...o,
    });
  const addUser = () => {
    const id = randomUUID();
    opened.sqlite
      .prepare(
        "INSERT INTO users (id, username, password_hash, password_changed_at, created_at, updated_at) VALUES (?,?,?,1,1,1)",
      )
      .run(id, `u-${id}`, "x");
    return id;
  };
  const ledger = (libraryId: string, key: string, size: number, userId: string, extra = {}) => {
    const r = {
      deletedAt: null as number | null,
      deletedReason: null as string | null,
      ...extra,
    };
    opened.sqlite
      .prepare(
        "INSERT INTO uploaded_objects (id, user_id, library_id, group_id, key, size, kind, created_at, deleted_at, deleted_reason) VALUES (?,?,?,?,?,?,?,1,?,?)",
      )
      .run(randomUUID(), userId, libraryId, "g", key, size, "audio", r.deletedAt, r.deletedReason);
  };
  const ledgerRow = (libraryId: string, key: string) =>
    rows<{ size: number; deleted_at: number | null; deleted_reason: string | null }>(
      "SELECT size, deleted_at, deleted_reason FROM uploaded_objects WHERE library_id = ? AND key = ?",
      libraryId,
      key,
    )[0];
  return {
    opened,
    clock,
    svc,
    registry,
    chaos,
    calls,
    rows,
    addLib,
    scan,
    addUser,
    ledger,
    ledgerRow,
  };
}

/** Everything a scan derives, without ids or timestamps, for differential comparison. */
function snapshot(rows: <T>(sql: string, ...a: unknown[]) => T[]) {
  const q = (sql: string) => rows<Record<string, unknown>>(sql);
  return {
    items: q(
      "SELECT source_key, kind, title, sort_title, duration_ms, fingerprint, (SELECT hash FROM art WHERE art.id = items.cover_art_id) cover, missing_since IS NULL visible FROM items ORDER BY source_key",
    ),
    files: q(
      "SELECT key, size, etag, mime, duration_ms, codec, probe_status, missing_since IS NULL present FROM files ORDER BY key",
    ),
    books: q(
      "SELECT i.source_key, b.subtitle, b.asin, b.language, b.metadata_source, b.publish_year FROM books b JOIN items i ON i.id = b.item_id ORDER BY 1",
    ),
    bookFiles: q(
      "SELECT i.source_key, f.key, bf.idx, bf.offset_ms FROM book_files bf JOIN items i ON i.id = bf.item_id JOIN files f ON f.id = bf.file_id ORDER BY 1, 3",
    ),
    chapters: q(
      "SELECT i.source_key, c.idx, c.start_ms, c.end_ms, c.title FROM chapters c JOIN items i ON i.id = c.item_id ORDER BY 1, 2",
    ),
    people: q(
      "SELECT i.source_key, p.name, ip.role, ip.idx FROM item_people ip JOIN items i ON i.id = ip.item_id JOIN people p ON p.id = ip.person_id ORDER BY 1, 3, 4",
    ),
    series: q(
      "SELECT i.source_key, s.name, x.sequence FROM item_series x JOIN items i ON i.id = x.item_id JOIN series s ON s.id = x.series_id ORDER BY 1",
    ),
    albums: q(
      "SELECT i.source_key, ar.name artist, a.year, a.type, a.compilation, a.disc_count FROM albums a JOIN items i ON i.id = a.item_id JOIN artists ar ON ar.id = a.album_artist_id ORDER BY 1",
    ),
    tracks: q(
      "SELECT f.key, t.disc, t.number, t.title, i.source_key FROM tracks t JOIN files f ON f.id = t.file_id JOIN items i ON i.id = t.album_item_id ORDER BY f.key",
    ),
    trackArtists: q(
      "SELECT f.key, ar.name, ta.idx FROM track_artists ta JOIN tracks t ON t.id = ta.track_id JOIN files f ON f.id = t.file_id JOIN artists ar ON ar.id = ta.artist_id ORDER BY f.key, ta.idx",
    ),
    artists: q("SELECT name, norm_name, sort_name FROM artists ORDER BY norm_name"),
    itemSearch: q(
      "SELECT title, subtitle, authors, narrators, series FROM item_search ORDER BY title",
    ),
    musicSearch: q(
      "SELECT entity_type, title, artist, album FROM music_search ORDER BY 1, 2, 3, 4",
    ),
  };
}

const dirty = (rows: <T>(sql: string, ...a: unknown[]) => T[]) =>
  rows<{ n: number }>("SELECT count(*) n FROM files WHERE missing_since IS NOT NULL")[0]?.n;

// --- differential: a scoped scan of each folder equals a full scan --------------------------------

describe("scoped scan equals a full scan of the same bucket", () => {
  it("book library", async () => {
    const p = "dbk/";
    const f1 = "Jane Austen/Pride and Prejudice {Rosamund Pike}/";
    const f2 = "Terry Pratchett/Discworld/Vol 1 - 1983 - The Colour of Magic/";
    await put(`${p}${f1}book.m4b`, fx.m4b);
    await put(`${p}${f1}cover.jpg`, fx.coverJpg);
    for (const [i, n] of [1, 2, 10].entries())
      await put(`${p}${f2}Part ${n}.mp3`, fx.parts[i] as Buffer);

    const full = makeEnv();
    const fl = full.addLib("Books", "book", p);
    const fr = await full.scan(fl);
    expect(fr.ok).toBe(true);

    const part = makeEnv();
    const pl = part.addLib("Books", "book", p);
    const r1 = await part.scan(pl, { scope: [f1] });
    expect(r1.ok).toBe(true);
    expect(r1.counts.listed).toBe(2);
    expect(part.rows<{ n: number }>("SELECT count(*) n FROM items")[0]?.n).toBe(1);
    const r2 = await part.scan(pl, { scope: [f2] });
    expect(r2.ok).toBe(true);
    expect(r2.counts.listed).toBe(3);
    expect(r2.counts.new).toBe(3);
    expect(snapshot(part.rows)).toEqual(snapshot(full.rows));
    expect(snapshot(part.rows).items).toHaveLength(2);

    // A repeat of a scoped scan changes nothing.
    const again = await part.scan(pl, { scope: [f1, f2] });
    expect(again.ok && again.counts).toMatchObject({ new: 0, changed: 0, missing: 0, probed: 0 });
    expect(snapshot(part.rows)).toEqual(snapshot(full.rows));
  }, 240_000);

  it("music library", async () => {
    const p = "dmu/";
    const folders = [
      "Radiohead/OK Computer/",
      "Beck/Two Discs/",
      "Various/Mix Tape/",
      "Miles Davis/Feat Album/",
      "Untagged Artist/2001 - Plain Album/",
      "Opus Artist/Opus Album/",
    ];
    let count = 0;
    for (const [rel, body] of Object.entries(mfx.files)) {
      if (folders.some((f) => rel.startsWith(f))) {
        await put(p + rel, body);
        count++;
      }
    }
    const full = makeEnv();
    const fl = full.addLib("Music", "music", p);
    expect((await full.scan(fl)).ok).toBe(true);

    const part = makeEnv();
    const pl = part.addLib("Music", "music", p);
    let listed = 0;
    for (const f of folders) {
      const r = await part.scan(pl, { scope: [f] });
      expect(r.ok, f).toBe(true);
      listed += r.counts.listed;
    }
    expect(listed).toBe(count);
    expect(snapshot(part.rows)).toEqual(snapshot(full.rows));
    expect(snapshot(part.rows).albums.length).toBeGreaterThanOrEqual(6);

    // One scope with a disc-folder album and a nested folder, and a scoped rescan, change nothing.
    const again = await part.scan(pl, { scope: ["Beck/", "Radiohead/OK Computer/"] });
    expect(again.ok && again.counts).toMatchObject({ new: 0, changed: 0, missing: 0 });
    expect(snapshot(part.rows)).toEqual(snapshot(full.rows));
  }, 300_000);
});

// --- a scoped scan stays inside its scope ---------------------------------------------------------

describe("scope isolation", () => {
  it("never marks anything outside the scope missing and never touches other items (books)", async () => {
    const p = "iso/";
    const keys = {
      one: `${p}Author/Book One/01.mp3`,
      two: `${p}Author/Book Two/01.mp3`,
      three: `${p}Other/Book Three/01.mp3`,
    };
    await put(keys.one, Buffer.from("one-v1"));
    await put(keys.two, Buffer.from("two"));
    await put(keys.three, Buffer.from("three!"));
    const t = makeEnv({ stubProbe: true });
    const lib = t.addLib("Iso", "book", p);
    expect((await t.scan(lib)).ok).toBe(true);
    const before = snapshot(t.rows);

    // Outside the scope: one object vanishes, one changes. Inside: one changes.
    await del(keys.two);
    await put(keys.three, Buffer.from("three-changed"));
    await put(keys.one, Buffer.from("one-version-2"));
    t.calls.length = 0;
    const r = await t.scan(lib, { scope: ["Author/Book One/"] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.counts).toMatchObject({ listed: 1, changed: 1, missing: 0, new: 0 });
    expect(t.calls).toEqual([keys.one]);
    expect(dirty(t.rows)).toBe(0);
    const after = snapshot(t.rows);
    // Book Two and Book Three rows are byte-for-byte what they were; Book One changed.
    const rest = (s: ReturnType<typeof snapshot>) =>
      s.files.filter((f) => f.key !== keys.one).map((f) => JSON.stringify(f));
    expect(rest(after)).toEqual(rest(before));
    expect(after.files.find((f) => f.key === keys.one)?.size).toBe(13);
    expect(after.items.filter((i) => (i.source_key as string).includes("Book One"))).toHaveLength(
      1,
    );
    expect(after.items.map((i) => i.visible)).toEqual([1, 1, 1]);

    // Scoped to Book Two with force (the delete path): only Book Two goes.
    const del2 = await t.scan(lib, { scope: ["Author/Book Two/"], force: true });
    expect(del2.ok).toBe(true);
    if (del2.ok) expect(del2.counts).toMatchObject({ listed: 0, missing: 1 });
    expect(
      t.rows<{ key: string; m: number }>(
        "SELECT key, missing_since IS NOT NULL m FROM files ORDER BY key",
      ),
    ).toEqual([
      { key: keys.one, m: 0 },
      { key: keys.two, m: 1 },
      { key: keys.three, m: 0 },
    ]);
    // Book Three's change is still unseen until its own scan or a full scan.
    expect(
      t.rows<{ size: number }>("SELECT size FROM files WHERE key = ?", keys.three)[0]?.size,
    ).toBe(6);
    const full = await t.scan(lib);
    expect(full.ok).toBe(true);
    expect(
      t.rows<{ size: number }>("SELECT size FROM files WHERE key = ?", keys.three)[0]?.size,
    ).toBe(13);
  }, 120_000);

  it("never marks anything outside the scope missing (music)", async () => {
    const p = "isom/";
    const a = `${p}Art/Album A/01.mp3`;
    const b = `${p}Art/Album B/01.mp3`;
    const c = `${p}Other/Album C/01.mp3`;
    for (const k of [a, b, c]) await put(k, Buffer.from(k));
    const t = makeEnv({ stubProbe: true });
    const lib = t.addLib("IsoM", "music", p);
    expect((await t.scan(lib)).ok).toBe(true);
    const artistsBefore = t.rows<{ n: number }>("SELECT count(*) n FROM artists")[0]?.n;
    await del(b);
    await del(c);
    await put(a, Buffer.from("a changed"));
    const r = await t.scan(lib, { scope: ["Art/Album A/"] });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.counts).toMatchObject({ listed: 1, changed: 1, missing: 0 });
    expect(dirty(t.rows)).toBe(0);
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM items")[0]?.n).toBe(3);
    // Album B's folder gone, forced and scoped: B is hidden, A and C stay, the shared artist stays.
    const rb = await t.scan(lib, { scope: ["Art/Album B/"], force: true });
    expect(rb.ok).toBe(true);
    expect(
      t.rows<{ key: string; m: number }>(
        "SELECT key, missing_since IS NOT NULL m FROM files ORDER BY key",
      ),
    ).toEqual([
      { key: a, m: 0 },
      { key: b, m: 1 },
      { key: c, m: 0 },
    ]);
    // Past the grace period a second scoped purge removes B only; artists C still needs survive.
    t.clock.t += 100 * HOUR;
    const rp = await t.scan(lib, { scope: ["Art/Album B/"], force: true });
    expect(rp.ok && rp.counts.purged).toBe(1);
    expect(
      t
        .rows<{ source_key: string }>("SELECT source_key FROM items ORDER BY 1")
        .map((i) => i.source_key),
    ).toEqual([`${p}Art/Album A/`, `${p}Other/Album C/`]);
    expect(t.rows<{ key: string }>("SELECT key FROM files ORDER BY key").map((f) => f.key)).toEqual(
      [a, c],
    );
    // Album C is gone from the bucket but outside the scope: still there.
    expect(artistsBefore).toBeGreaterThan(0);
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM artists")[0]?.n).toBe(1);
  }, 120_000);

  it("an artist left without albums is dropped only when its folder was in scope", async () => {
    const p = "isoa/";
    const k1 = `${p}Solo/Only/01.mp3`;
    const k2 = `${p}Keep/Album/01.mp3`;
    await put(k1, Buffer.from("solo"));
    await put(k2, Buffer.from("keep"));
    const t = makeEnv({ stubProbe: true });
    const lib = t.addLib("IsoA", "music", p);
    expect((await t.scan(lib)).ok).toBe(true);
    // Stub tags give every track the artist "Artist": one artist referenced from both folders.
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM artists")[0]?.n).toBe(1);
    // An unreferenced artist outside the scope is not the scoped scan's business.
    t.opened.sqlite
      .prepare(
        "INSERT INTO artists (id, library_id, name, norm_name, sort_name, created_at) SELECT 'orphan', id, 'Orphan', 'orphan', 'orphan', 1 FROM libraries",
      )
      .run();
    await del(k1);
    const r = await t.scan(lib, { scope: ["Solo/Only/"], force: true });
    expect(r.ok).toBe(true);
    expect(t.rows<{ id: string }>("SELECT id FROM artists WHERE id = 'orphan'")).toHaveLength(1);
    const full = await t.scan(lib);
    expect(full.ok).toBe(true);
    expect(t.rows<{ id: string }>("SELECT id FROM artists WHERE id = 'orphan'")).toHaveLength(0);
  }, 120_000);
});

// --- mass-missing guard counted in scope, force ------------------------------------------------------

async function seedMany(p: string) {
  const many = Array.from(
    { length: 22 },
    (_, i) => `${p}Many/Big/part ${String(i).padStart(2, "0")}.mp3`,
  );
  const others = Array.from({ length: 25 }, (_, i) => `${p}Other/Book ${i}/a.mp3`);
  await Promise.all([...many, ...others].map((k) => put(k, Buffer.from(`obj ${k}`))));
  return { many, others };
}

describe("mass-missing guard in scope", () => {
  it("counts known and missing inside the scope; force removes a whole folder", async () => {
    const p = "gd1/";
    const { many, others } = await seedMany(p);
    const t = makeEnv({ stubProbe: true, graceMs: 72 * HOUR });
    const lib = t.addLib("Guard", "book", p);
    const first = await t.scan(lib);
    expect(first.ok).toBe(true);
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM files")[0]?.n).toBe(47);

    for (const k of many) await del(k);
    // In scope: 22 of 22 known files missing: refused, nothing written.
    const refused = await t.scan(lib, { scope: ["Many/Big/"] });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toContain("refusing to mark 22 of 22 files missing");
    expect(dirty(t.rows)).toBe(0);

    // force: the folder is removed, nothing else is touched.
    const forced = await t.scan(lib, { scope: ["Many/Big/"], force: true });
    expect(forced.ok).toBe(true);
    if (forced.ok) expect(forced.counts).toMatchObject({ listed: 0, missing: 22 });
    expect(dirty(t.rows)).toBe(22);
    expect(
      t.rows<{ n: number }>(
        "SELECT count(*) n FROM files WHERE missing_since IS NOT NULL AND key LIKE ?",
        `${p}Many/Big/%`,
      )[0]?.n,
    ).toBe(22);
    expect(
      t.rows<{ n: number }>("SELECT count(*) n FROM items WHERE missing_since IS NOT NULL")[0]?.n,
    ).toBe(1);

    // After the grace period a forced scoped scan purges the folder; every other book remains.
    t.clock.t += 100 * HOUR;
    const purged = await t.scan(lib, { scope: ["Many/Big/"], force: true });
    expect(purged.ok && purged.counts.purged).toBe(22);
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM files")[0]?.n).toBe(others.length);
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM items")[0]?.n).toBe(others.length);
  }, 120_000);

  it("the same deletion is not refused by a full scan (the guard sees the whole library)", async () => {
    const p = "gd2/";
    const { many } = await seedMany(p);
    const t = makeEnv({ stubProbe: true });
    const lib = t.addLib("Guard2", "book", p);
    expect((await t.scan(lib)).ok).toBe(true);
    for (const k of many) await del(k);
    const full = await t.scan(lib);
    expect(full.ok).toBe(true);
    expect(dirty(t.rows)).toBe(22);
  }, 120_000);
});

// --- uploaded_objects reconcile ------------------------------------------------------------------------

describe("uploaded_objects reconcile", () => {
  it("refreshes sizes, revives and frees rows, only inside the scope", async () => {
    const p = "led/";
    const a = `${p}A/One/a.mp3`;
    const back = `${p}A/One/back.mp3`;
    const b = `${p}B/Two/a.mp3`;
    await put(a, Buffer.from("12345"));
    await put(back, Buffer.from("123456"));
    await put(b, Buffer.from("1234567"));
    const t = makeEnv({ stubProbe: true });
    const lib = t.addLib("Led", "book", p);
    const u = t.addUser();
    t.ledger(lib.id, a, 999, u); // live, stale size
    t.ledger(lib.id, `${p}A/One/cover.jpg`, 10, u); // live, absent
    t.ledger(lib.id, `${p}A/One/old.mp3`, 10, u, { deletedAt: 5, deletedReason: "user" }); // stays deleted
    t.ledger(lib.id, back, 1, u, { deletedAt: 5, deletedReason: "scan" }); // back in the bucket
    t.ledger(lib.id, b, 777, u); // outside the first scope
    t.ledger(lib.id, `${p}B/Two/gone.mp3`, 10, u); // outside, absent
    t.ledger("another-library", a, 999, u); // other library, same key

    const r = await t.scan(lib, { scope: ["A/One/"] });
    expect(r.ok).toBe(true);
    expect(t.ledgerRow(lib.id, a)).toEqual({ size: 5, deleted_at: null, deleted_reason: null });
    expect(t.ledgerRow(lib.id, `${p}A/One/cover.jpg`)).toMatchObject({
      size: 10,
      deleted_at: t.clock.t,
      deleted_reason: "scan",
    });
    expect(t.ledgerRow(lib.id, `${p}A/One/old.mp3`)).toEqual({
      size: 10,
      deleted_at: 5,
      deleted_reason: "user",
    });
    expect(t.ledgerRow(lib.id, back)).toEqual({ size: 6, deleted_at: null, deleted_reason: null });
    // Outside the scope, and the other library: untouched.
    expect(t.ledgerRow(lib.id, b)).toEqual({ size: 777, deleted_at: null, deleted_reason: null });
    expect(t.ledgerRow(lib.id, `${p}B/Two/gone.mp3`)).toMatchObject({ deleted_at: null });
    expect(t.ledgerRow("another-library", a)).toEqual({
      size: 999,
      deleted_at: null,
      deleted_reason: null,
    });

    // A full scan covers the rest of the library.
    expect((await t.scan(lib)).ok).toBe(true);
    expect(t.ledgerRow(lib.id, b)).toEqual({ size: 7, deleted_at: null, deleted_reason: null });
    expect(t.ledgerRow(lib.id, `${p}B/Two/gone.mp3`)).toMatchObject({
      deleted_at: t.clock.t,
      deleted_reason: "scan",
    });
    expect(t.ledgerRow("another-library", a)?.size).toBe(999);
  }, 120_000);

  it("a refused or failed run never touches the ledger", async () => {
    const p = "led2/";
    const { many } = await seedMany(p);
    const t = makeEnv({ stubProbe: true });
    const lib = t.addLib("Led2", "book", p);
    const u = t.addUser();
    expect((await t.scan(lib)).ok).toBe(true);
    for (const k of many) t.ledger(lib.id, k, 1, u);
    for (const k of many) await del(k);

    // Refused by the mass-missing guard (in scope): rows keep their quota.
    const refused = await t.scan(lib, { scope: ["Many/Big/"] });
    expect(refused.ok).toBe(false);
    expect(
      t.rows<{ n: number }>(
        "SELECT count(*) n FROM uploaded_objects WHERE deleted_at IS NOT NULL",
      )[0]?.n,
    ).toBe(0);
    expect(t.ledgerRow(lib.id, many[0] as string)?.size).toBe(1);

    // A failed listing: same.
    t.chaos.failList = true;
    const failed = await t.scan(lib, { scope: ["Many/Big/"], force: true });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).toContain("listing failed");
    t.chaos.failList = false;
    expect(
      t.rows<{ n: number }>(
        "SELECT count(*) n FROM uploaded_objects WHERE deleted_at IS NOT NULL",
      )[0]?.n,
    ).toBe(0);

    // Forced and successful: the whole folder's bytes are freed, in the same step as the marking.
    const forced = await t.scan(lib, { scope: ["Many/Big/"], force: true });
    expect(forced.ok).toBe(true);
    expect(
      t.rows<{ n: number }>(
        "SELECT count(*) n FROM uploaded_objects WHERE deleted_reason = 'scan'",
      )[0]?.n,
    ).toBe(22);
  }, 120_000);

  it("music scans reconcile too", async () => {
    const p = "ledm/";
    const a = `${p}Art/Album/01.mp3`;
    await put(a, Buffer.from("abc"));
    const t = makeEnv({ stubProbe: true });
    const lib = t.addLib("LedM", "music", p);
    const u = t.addUser();
    t.ledger(lib.id, a, 1, u);
    t.ledger(lib.id, `${p}Art/Album/missing.mp3`, 2, u);
    t.ledger(lib.id, `${p}Elsewhere/x.mp3`, 3, u);
    expect((await t.scan(lib, { scope: ["Art/Album/"] })).ok).toBe(true);
    expect(t.ledgerRow(lib.id, a)).toEqual({ size: 3, deleted_at: null, deleted_reason: null });
    expect(t.ledgerRow(lib.id, `${p}Art/Album/missing.mp3`)?.deleted_reason).toBe("scan");
    expect(t.ledgerRow(lib.id, `${p}Elsewhere/x.mp3`)).toEqual({
      size: 3,
      deleted_at: null,
      deleted_reason: null,
    });
  }, 60_000);
});

// --- one store per library bucket ---------------------------------------------------------------------

describe("registry: libraries scan through the bucket they name", () => {
  it("scans (full and scoped) and presigns through each library's own bucket", async () => {
    const p = "reg/";
    const media = `${p}Au/BookM/a.mp3`;
    const sec = `${p}Au/BookS/a.mp3`;
    const secMusic = "regmu/Art/Alb/01.mp3";
    await put(media, fx.loose);
    await put(sec, fx.loose, "second");
    await put(secMusic, mfx.files["Radiohead/OK Computer/01 Airbag.flac"] ?? fx.loose, "second");

    const t = makeEnv(); // real ffprobe over presigned URLs of the right bucket
    const l1 = t.addLib("InMedia", "book", p, null);
    const l2 = t.addLib("InSecond", "book", p, "second");
    const l3 = t.addLib("MusicSecond", "music", "regmu/", "second");

    t.svc.start(l1, { trigger: "manual" });
    t.svc.start(l2, { trigger: "manual" });
    t.svc.start(l3, { trigger: "manual" });
    await t.svc.idle();
    for (const l of [l1, l2, l3]) expect(t.svc.lastRun(l.id)?.status, l.name).toBe("ok");
    const keysOf = (id: string) =>
      t.rows<{ key: string }>("SELECT key FROM files WHERE library_id = ?", id).map((r) => r.key);
    expect(keysOf(l1.id)).toEqual([media]);
    expect(keysOf(l2.id)).toEqual([sec]);
    expect(keysOf(l3.id)).toEqual([secMusic]);
    expect(
      t.rows<{ n: number }>("SELECT count(*) n FROM files WHERE probe_status = 'ok'")[0]?.n,
    ).toBe(3);
    expect(t.rows<{ n: number }>("SELECT count(*) n FROM tracks")[0]?.n).toBe(1);

    // A scoped run through the service, in the second bucket.
    await put(`${p}Au/BookS2/a.mp3`, fx.loose, "second");
    const { run } = t.svc.startScoped(l2, ["Au/BookS2/"], { trigger: "upload" });
    expect(run.scope).toEqual(["Au/BookS2/"]);
    await t.svc.idle();
    const done = t.svc.get(l2.id, run.id);
    expect(done?.status).toBe("ok");
    expect(done?.counts).toMatchObject({ listed: 1, new: 1 });
    expect(keysOf(l2.id).sort()).toEqual([sec, `${p}Au/BookS2/a.mp3`].sort());

    // The registry hands out the right store per library: presigned URLs name the bucket.
    const url2 = await t.registry.forLibrary({ bucket: "second" }).presignGet(sec, 60);
    const url1 = await t.registry.forLibrary({ bucket: null }).presignGet(media, 60);
    expect(url2).toContain("/second/");
    expect(url1).toContain("/media/");
  }, 240_000);
});
