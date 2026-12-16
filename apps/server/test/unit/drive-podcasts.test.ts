/**
 * Podcast libraries in a user's writable Google Drive (DRIVE-PODCASTS-SPEC P1-P3, tests P5). Fake
 * Google and a fake publisher only: nothing here talks to a real Drive or the real media bucket (the
 * bucket store is a recorder that must stay untouched by Drive libraries).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { DriveSettings } from "../../src/config.js";
import { loadConfig } from "../../src/config.js";
import { DriveWriteRefusedError } from "../../src/drive/write-guard.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createPodcasts, type PodcastsApi } from "../../src/podcasts/index.js";
import { type DriveMediaEnv, makeDriveMediaEnv } from "../helpers/drive-media-env.js";
import type { FakeFile } from "../helpers/fake-drive.js";
import {
  FakePodcastStore,
  feedXml,
  makePodcastFixtures,
  type PodcastFixtures,
  Publisher,
} from "../helpers/podcast-env.js";

const DAY = 86_400_000;
const FOLDER = "application/vnd.google-apps.folder";

let pub: Publisher;
let fx: PodcastFixtures;
let seq = 0;

beforeAll(async () => {
  fx = makePodcastFixtures();
  pub = await new Publisher().start();
  pub.file("/a.mp3", fx.mp3).file("/b.mp3", fx.mp3b);
});
afterAll(async () => {
  await pub.close();
});

interface Env {
  e: DriveMediaEnv;
  pods: PodcastsApi;
  bucket: FakePodcastStore;
}
const envs: Env[] = [];
afterEach(async () => {
  for (const x of envs.splice(0)) {
    await x.pods.idle().catch(() => undefined);
    await x.e.cleanup();
  }
});

async function mk(o: { config?: Partial<DriveSettings> } = {}): Promise<Env> {
  const dataDir = mkdtempSync(join(tmpdir(), "sb-dpod-"));
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  const cfg = loadConfig({
    SB_PUBLIC_URL: "https://sb.example.test",
    SB_SECRET_KEY: "x".repeat(40),
    SB_S3_ENDPOINT: "http://127.0.0.1:9",
    SB_S3_BUCKET: "media",
    SB_S3_ACCESS_KEY_ID: "k",
    SB_S3_SECRET_ACCESS_KEY: "s",
    SB_DATA_DIR: dataDir,
    SB_PODCAST_ALLOW_HOSTS: "127.0.0.1:*",
    SB_PODCAST_PRESERVE_CONCURRENCY: "1",
    SB_PODCAST_RETENTION_GRACE_HOURS: "0",
    SB_LOG_LEVEL: "silent",
  });
  const bucket = new FakePodcastStore();
  const e = await makeDriveMediaEnv({
    config: o.config,
    podcastChunkBytes: 256 * 1024,
    podcasts: (a, { metrics }, driveStore) =>
      createPodcasts({
        db: a.opened.db,
        config: cfg,
        store: bucket as never,
        driveStore,
        logger: createSilentLogger(),
        metrics,
        version: "test",
        now: () => a.clock.t,
        random: () => 0.5,
        preserve: { headroomBytes: 0 },
        cache: { headroomBytes: 0 },
      }),
  });
  const pods = e.podcasts as PodcastsApi;
  const x = { e, pods, bucket };
  envs.push(x);
  return x;
}

type Signed = Awaited<ReturnType<DriveMediaEnv["user"]>>;

/** A connected write-scope owner and a Drive podcast library on a fresh folder. */
async function podcastLibrary(x: Env, name = "owner") {
  const owner = await x.e.user(name);
  const folder = x.e.fake.addFolder(`Pods of ${name}`);
  const made = await x.e.library(owner, folder, `Drive Pods ${name}`, "podcast", "write");
  expect(made.res.statusCode, made.res.body).toBe(201);
  expect(made.res.json().library).toMatchObject({ kind: "podcast", storageType: "gdrive" });
  return { owner, folder, lib: made.id, connectionId: made.connectionId };
}

async function addShow(
  x: Env,
  who: Signed,
  lib: string,
  body: Record<string, unknown> = { storageMode: "preserve", backfill: 2 },
) {
  const path = `/feed-${++seq}.xml`;
  const t = x.e.clock.t;
  pub.feed(path, () =>
    feedXml({
      title: "Test Show",
      items: [
        { guid: "g1", title: "Ep 1", pubDate: t - DAY, url: pub.url("/a.mp3"), duration: "0:03" },
        { guid: "g2", title: "Ep 2", pubDate: t - 2 * DAY, url: pub.url("/b.mp3") },
      ],
    }),
  );
  const res = await x.e.api.post(
    "/api/podcasts",
    { libraryId: lib, feedUrl: pub.url(path), ...body },
    { cookie: who.cookie },
  );
  return { res, id: res.json().id as string, path };
}

async function settle(x: Env) {
  await x.pods.preserve.runWorker();
  await x.pods.idle();
}

const rows = <T>(x: Env, q: string, ...a: unknown[]) =>
  x.e.opened.sqlite.prepare(q).all(...a) as T[];
const one = <T>(x: Env, q: string, ...a: unknown[]) => x.e.opened.sqlite.prepare(q).get(...a) as T;

const episodesOf = (x: Env, podcastId: string) =>
  rows<{ id: string; title: string; file_id: string | null; preserve_state: string }>(
    x,
    "SELECT id, title, file_id, preserve_state, preserve_error FROM episodes WHERE podcast_item_id = ? ORDER BY pub_date DESC",
    podcastId,
  );

const driveFiles = (x: Env, pred: (f: FakeFile) => boolean) =>
  [...x.e.fake.files.values()].filter(pred);

/** No request to Google was ever a permanent delete, an emptyTrash or a permissions call. */
function noDestructiveCalls(x: Env) {
  for (const r of x.e.fake.requests) {
    expect(r.method).not.toBe("DELETE");
    expect(r.path).not.toMatch(/emptyTrash|permissions/);
  }
}

describe("P1: creating a Drive podcast library", () => {
  it("is allowed on a writable folder; the folder check says podcastAllowed", async () => {
    const x = await mk();
    const { owner, connectionId, folder } = await podcastLibrary(x);
    const check = await x.e.api.post(
      "/api/drive/folders/check",
      { connectionId, folder: folder.id },
      { cookie: owner.cookie },
    );
    expect(check.json()).toMatchObject({ writable: true, podcastAllowed: true });
  });

  it("refuses a read-scope connection (409 drive_podcast_needs_write) and says so in the check", async () => {
    const x = await mk();
    const u = await x.e.user("reader");
    const folder = x.e.fake.addFolder("Pods");
    const made = await x.e.library(u, folder, "Pods", "podcast", "read");
    expect(made.res.statusCode).toBe(409);
    expect(made.res.json().error.code).toBe("drive_podcast_needs_write");
    expect(made.res.json().error.message).toMatch(/needs permission to add files there/);
    const check = await x.e.api.post(
      "/api/drive/folders/check",
      { connectionId: made.connectionId, folder: folder.id },
      { cookie: u.cookie },
    );
    expect(check.json()).toMatchObject({ writable: false, podcastAllowed: false });
    // A read-scope connection is still fine for audiobooks.
    const books = await x.e.api.post(
      "/api/libraries",
      {
        name: "Books",
        kind: "book",
        source: { type: "gdrive", connectionId: made.connectionId, folder: folder.id },
      },
      { cookie: u.cookie },
    );
    expect(books.statusCode).toBe(201);
  });

  it("refuses a folder the account cannot add files to", async () => {
    const x = await mk();
    const u = await x.e.user("rouser");
    const folder = x.e.fake.addFolder("Shared with me", { canAddChildren: false });
    const made = await x.e.library(u, folder, "Pods", "podcast", "write");
    expect(made.res.statusCode).toBe(409);
    expect(made.res.json().error.code).toBe("drive_podcast_needs_write");
    expect(rows(x, "SELECT id FROM libraries WHERE kind = 'podcast'")).toEqual([]);
  });

  it("refuses on a read-only server (SB_DRIVE_READ_ONLY)", async () => {
    const x = await mk({ config: { readOnly: true } });
    const u = await x.e.user("rouser");
    const folder = x.e.fake.addFolder("Pods");
    const made = await x.e.library(u, folder, "Pods", "podcast", "write");
    expect(made.res.statusCode).toBe(409);
    expect(made.res.json().error.code).toBe("drive_podcast_needs_write");
  });

  it("does not let a user create a podcast library in the bucket", async () => {
    const x = await mk();
    const u = await x.e.user("plain");
    const res = await x.e.api.post(
      "/api/libraries",
      { name: "Bucket Pods", kind: "podcast" },
      { cookie: u.cookie },
    );
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(rows(x, "SELECT id FROM libraries WHERE kind = 'podcast'")).toEqual([]);
  });

  it("counts against the Drive library cap", async () => {
    const x = await mk({ config: { maxLibrariesPerUser: 1 } });
    const { owner, connectionId } = await podcastLibrary(x);
    const f2 = x.e.fake.addFolder("More");
    const res = await x.e.api.post(
      "/api/libraries",
      { name: "More", kind: "podcast", source: { type: "gdrive", connectionId, folder: f2.id } },
      { cookie: owner.cookie },
    );
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("drive_limit");
  });
});

describe("P1: never synced or scanned", () => {
  it("the changes poll and the scan refresh skip podcast libraries; dropped files are not adopted", async () => {
    const x = await mk();
    const { folder, lib } = await podcastLibrary(x);
    const dropped = x.e.fake.addFile("dropped.mp3", fx.mp3, { parents: [folder.id] });
    const row = x.e.runtime.libraryRow(lib);
    if (!row) throw new Error("no row");
    const before = x.e.fake.requests.length;
    await x.e.runtime.pollOnce(row, x.e.scans);
    await x.e.runtime.prepare(row, { trigger: "manual", full: true, scoped: false });
    await x.e.runtime.prepare(row, { trigger: "schedule", full: false, scoped: false });
    expect(x.e.fake.requests.length).toBe(before);
    expect(x.e.runtime.syncedLibraryRows().map((l) => l.id)).not.toContain(lib);
    expect(rows(x, "SELECT file_id FROM drive_nodes WHERE library_id = ?", lib)).toEqual([]);
    expect(dropped.trashed).toBe(false);
  });
});

describe("P2: preserve into Drive", () => {
  it("uploads into <show>/… with appProperties, records nodes and files rows, never the bucket", async () => {
    const x = await mk();
    const { owner, folder, lib } = await podcastLibrary(x);
    const show = await addShow(x, owner, lib);
    expect(show.res.statusCode, show.res.body).toBe(201);
    await settle(x);
    const eps = episodesOf(x, show.id);
    expect(eps.map((e) => e.preserve_state)).toEqual(["done", "done"]);
    // One show folder under the library root, marked as ours.
    const folders = driveFiles(x, (f) => f.parents.includes(folder.id) && f.mimeType === FOLDER);
    expect(folders).toHaveLength(1);
    const showFolder = folders[0] as FakeFile;
    expect(showFolder.name).toMatch(/^Test Show \[[0-9a-f]{8}\]$/);
    expect(showFolder.appProperties).toEqual({ sb_podcast: "1", sb_library: lib });
    // Episode files in it, marked, with the publisher's bytes.
    const copies = driveFiles(x, (f) => f.parents.includes(showFolder.id));
    expect(copies).toHaveLength(2);
    for (const c of copies) {
      expect(c.appProperties).toEqual({ sb_podcast: "1", sb_library: lib });
      expect(c.name).toMatch(/^\d{4}-\d{2}-\d{2} Ep \d \[[0-9a-f]{8}\]\.mp3$/);
    }
    expect(copies.map((c) => c.content?.length).sort()).toEqual(
      [fx.mp3.length, fx.mp3b.length].sort(),
    );
    // files rows under the library's virtual prefix, and the nodes recorded.
    const files = rows<{ key: string; size: number; etag: string }>(
      x,
      "SELECT key, size, etag FROM files WHERE library_id = ?",
      lib,
    );
    expect(files).toHaveLength(2);
    for (const f of files) {
      expect(f.key.startsWith(`drive/${lib}/${showFolder.name}/`)).toBe(true);
      expect(f.etag).toMatch(/^[0-9a-f]{32}$/);
    }
    const nodes = rows<{ file_id: string }>(
      x,
      "SELECT file_id FROM drive_nodes WHERE library_id = ?",
      lib,
    );
    expect(nodes.map((n) => n.file_id).sort()).toEqual(
      [showFolder.id, ...copies.map((c) => c.id)].sort(),
    );
    expect(x.bucket.calls).toEqual([]);
    expect(x.e.s3Calls).toEqual([]);
    noDestructiveCalls(x);
  });

  it("plays a Drive copy through the server stream route with Range (same response shape)", async () => {
    const x = await mk();
    const { owner, lib } = await podcastLibrary(x);
    const show = await addShow(x, owner, lib);
    await settle(x);
    const ep = episodesOf(x, show.id)[0] as { id: string };
    const s = await x.e.api.get(`/api/episodes/${ep.id}/stream`, { cookie: owner.cookie });
    expect(s.statusCode).toBe(200);
    expect(s.json()).toMatchObject({
      source: "proxy",
      url: `/api/episodes/${ep.id}/fetch`,
      mime: "audio/mpeg",
      fallbackUrl: `/api/episodes/${ep.id}/fetch`,
    });
    const hitsBefore = pub.hitsOf("/a.mp3");
    const r = await x.e.api.get(`/api/episodes/${ep.id}/fetch`, {
      cookie: owner.cookie,
      headers: { range: "bytes=0-99" },
    });
    expect(r.statusCode).toBe(206);
    expect(r.headers["content-range"]).toBe(`bytes 0-99/${fx.mp3.length}`);
    expect(r.rawPayload.equals(fx.mp3.subarray(0, 100))).toBe(true);
    expect(pub.hitsOf("/a.mp3")).toBe(hitsBefore); // served from Drive, not the publisher
    expect(x.e.fake.mediaRequests().length).toBeGreaterThan(0);
    expect(x.bucket.presigns).toEqual([]);
  });

  it("does not consult the server allowance; Drive copies do not count against it", async () => {
    const x = await mk();
    const { owner, lib } = await podcastLibrary(x);
    // A plain user with no server storage allowance at all.
    expect(
      one<{ m: number }>(
        x,
        "SELECT max_storage_bytes AS m FROM users WHERE id = ?",
        owner.account.id,
      ).m,
    ).toBe(0);
    const show = await addShow(x, owner, lib);
    expect(show.res.statusCode, show.res.body).toBe(201);
    await settle(x);
    expect(episodesOf(x, show.id).every((e) => e.file_id !== null)).toBe(true);
    const summary = await x.e.api.get("/api/storage/summary", { cookie: owner.cookie });
    expect(summary.json().allowance.usedBytes).toBe(0);
    const entry = summary.json().libraries.find((l: { id: string }) => l.id === lib);
    expect(entry).toMatchObject({ storage: "gdrive" });
    expect(entry.bytes).toBe(fx.mp3.length + fx.mp3b.length);
  });

  it("a run that fails after Drive made the file moves only that file to the bin", async () => {
    const x = await mk();
    const { owner, lib } = await podcastLibrary(x);
    // The read-back of the new file fails once (as if it vanished between the reply and the check).
    x.e.fake.faults.push({
      match: /^GET \/drive\/v3\/files\/new/,
      status: 404,
      body: { error: { code: 404, errors: [{ reason: "notFound" }] } },
      times: 1,
    });
    const show = await addShow(x, owner, lib, { storageMode: "preserve", backfill: 1 });
    await settle(x);
    const copies = driveFiles(
      x,
      (f) => f.appProperties.sb_podcast === "1" && f.mimeType !== FOLDER,
    );
    expect(copies).toHaveLength(1);
    expect(copies[0]?.trashed).toBe(true);
    expect(rows(x, "SELECT id FROM files WHERE library_id = ?", lib)).toEqual([]);
    const ep = rows<{ preserve_state: string }>(
      x,
      "SELECT preserve_state FROM episodes WHERE podcast_item_id = ? AND preserve_state != 'none'",
      show.id,
    );
    expect(ep).toEqual([{ preserve_state: "queued" }]); // retried later, with backoff
    // Only the copy was trashed, never the show folder.
    expect(driveFiles(x, (f) => f.mimeType === FOLDER && f.trashed)).toEqual([]);
    noDestructiveCalls(x);
  });

  it("maps a full Google Drive to the storage_full failure", async () => {
    const x = await mk();
    const { owner, lib } = await podcastLibrary(x);
    x.e.fake.faults.push({
      match: /^POST \/upload\/drive\/v3\/files$/,
      status: 403,
      body: { error: { code: 403, errors: [{ reason: "storageQuotaExceeded" }] } },
      times: 10,
    });
    const show = await addShow(x, owner, lib, { storageMode: "preserve", backfill: 1 });
    await settle(x);
    const eps = rows<{ preserve_state: string; preserve_error: string | null }>(
      x,
      "SELECT preserve_state, preserve_error FROM episodes WHERE podcast_item_id = ? AND preserve_state != 'none'",
      show.id,
    );
    expect(eps).toEqual([{ preserve_state: "failed", preserve_error: "storage_full" }]);
    expect(rows(x, "SELECT id FROM files WHERE library_id = ?", lib)).toEqual([]);
  });
});

describe("review fixes", () => {
  it("episodes of one show preserved at the same time share one show folder", async () => {
    const x = await mk();
    const { folder, lib } = await podcastLibrary(x);
    const store = x.e.drive?.podcasts?.storeFor(lib);
    if (!store) throw new Error("no Drive podcast store");
    const dir = mkdtempSync(join(tmpdir(), "sb-dpod-up-"));
    const pa = join(dir, "a.mp3");
    const pb = join(dir, "b.mp3");
    writeFileSync(pa, fx.mp3);
    writeFileSync(pb, fx.mp3b);
    const show = "Same Show [0123abcd]";
    await Promise.all([
      store.upload(`drive/${lib}/${show}/2026-01-01 A [11111111].mp3`, pa, {
        contentType: "audio/mpeg",
      }),
      store.upload(`drive/${lib}/${show}/2026-01-02 B [22222222].mp3`, pb, {
        contentType: "audio/mpeg",
      }),
    ]);
    const folders = driveFiles(x, (f) => f.parents.includes(folder.id) && f.mimeType === FOLDER);
    expect(folders).toHaveLength(1);
    const copies = driveFiles(
      x,
      (f) => f.appProperties.sb_podcast === "1" && f.mimeType !== FOLDER,
    );
    expect(copies).toHaveLength(2);
    for (const c of copies) expect(c.parents).toEqual([(folders[0] as FakeFile).id]);
    // Both are found again by their keys (nothing orphaned under a second folder).
    expect(await store.head(`drive/${lib}/${show}/2026-01-01 A [11111111].mp3`)).not.toBeNull();
    expect(await store.head(`drive/${lib}/${show}/2026-01-02 B [22222222].mp3`)).not.toBeNull();
  });

  it("retention leaves a copy (or a show folder) the owner moved out of the library folder", async () => {
    const x = await mk();
    const { owner, folder, lib } = await podcastLibrary(x);
    const kept = x.e.fake.addFolder("Keep these");
    // Show A: one copy moved out of its show folder. Show B: the whole show folder moved out.
    const a = await addShow(x, owner, lib, { storageMode: "preserve", backfill: 1 });
    await settle(x);
    const copyA = driveFiles(
      x,
      (f) => f.appProperties.sb_podcast === "1" && f.mimeType !== FOLDER,
    )[0] as FakeFile;
    x.e.fake.move(copyA.id, kept.id);
    const b = await addShow(x, owner, lib, { storageMode: "preserve", backfill: 1 });
    await settle(x);
    const copyB = driveFiles(
      x,
      (f) => f.appProperties.sb_podcast === "1" && f.mimeType !== FOLDER && f.id !== copyA.id,
    )[0] as FakeFile;
    const showFolderB = x.e.fake.files.get(copyB.parents[0] as string) as FakeFile;
    expect(showFolderB.parents).toEqual([folder.id]);
    x.e.fake.move(showFolderB.id, kept.id);
    for (const id of [a.id, b.id]) {
      // Streaming keeps the expiry marks (a preserving "keep all" would clear them).
      const m = await x.e.api.patch(
        `/api/podcasts/${id}`,
        { storageMode: "stream" },
        { cookie: owner.cookie },
      );
      expect(m.statusCode, m.body).toBe(200);
      const c = await x.e.api.post(
        `/api/podcasts/${id}/preserved/clear`,
        { includePinned: true },
        { cookie: owner.cookie },
      );
      expect(c.statusCode, c.body).toBe(200);
    }
    const res = await x.pods.preserve.sweep();
    expect(res.deleted).toBe(0);
    expect(copyA.trashed).toBe(false);
    expect(copyB.trashed).toBe(false);
    expect(x.e.fake.requests.some((r) => r.body.includes('"trashed":true'))).toBe(false);
    noDestructiveCalls(x);
  });

  it("a non-owner's refresh polls the feed but does not re-queue failed copies (owner's call)", async () => {
    const x = await mk();
    const { owner, lib } = await podcastLibrary(x);
    const show = await addShow(x, owner, lib, { storageMode: "preserve", backfill: 1 });
    await settle(x);
    const ep = episodesOf(x, show.id)[0] as { id: string };
    x.e.opened.sqlite
      .prepare(
        "UPDATE episodes SET preserve_state = 'failed', preserve_error = 'storage_full', file_id = NULL WHERE id = ?",
      )
      .run(ep.id);
    // A server admin (library_admin everywhere, not the owner) may refresh the owner's feed.
    const admin = await x.e.user("root", { admin: true });
    const r1 = await x.e.api.post(`/api/podcasts/${show.id}/refresh`, {}, { cookie: admin.cookie });
    expect(r1.statusCode, r1.body).toBe(202);
    await x.pods.idle();
    const state = () =>
      one<{ preserve_state: string }>(x, "SELECT preserve_state FROM episodes WHERE id = ?", ep.id)
        .preserve_state;
    expect(state()).toBe("failed");
    x.e.clock.t += 61_000;
    const r2 = await x.e.api.post(`/api/podcasts/${show.id}/refresh`, {}, { cookie: owner.cookie });
    expect(r2.statusCode, r2.body).toBe(202);
    await x.pods.idle();
    expect(state()).toBe("queued");
  });
});

describe("P3: retention, removal and delete", () => {
  it("retention moves only expired own copies to the bin, then drops their rows", async () => {
    const x = await mk();
    const { owner, lib } = await podcastLibrary(x);
    const show = await addShow(x, owner, lib);
    await settle(x);
    const [newer, older] = episodesOf(x, show.id) as unknown as [
      { file_id: string },
      { file_id: string },
    ];
    const keyOf = (fileId: string) =>
      one<{ key: string }>(x, "SELECT key FROM files WHERE id = ?", fileId).key;
    const nameOf = (fileId: string) => keyOf(fileId).split("/").pop();
    const olderName = nameOf(older.file_id);
    const newerName = nameOf(newer.file_id);
    const p = await x.e.api.patch(
      `/api/podcasts/${show.id}`,
      { retention: { kind: "last_n", value: 1 } },
      { cookie: owner.cookie },
    );
    expect(p.statusCode, p.body).toBe(200);
    const res = await x.pods.preserve.sweep();
    expect(res.deleted).toBe(1);
    const byName = (n: string | undefined) => driveFiles(x, (f) => f.name === n)[0] as FakeFile;
    expect(byName(olderName).trashed).toBe(true);
    expect(byName(newerName).trashed).toBe(false);
    expect(rows(x, "SELECT id FROM files WHERE library_id = ?", lib)).toHaveLength(1);
    // The trash was a metadata update with trashed=true, nothing else.
    const trashCalls = x.e.fake.requests.filter(
      (r) => r.method === "PATCH" && r.body.includes('"trashed":true'),
    );
    expect(trashCalls).toHaveLength(1);
    noDestructiveCalls(x);
  });

  it("refuses a recorded file without sb_podcast or from another library: nothing is trashed", async () => {
    const x = await mk();
    const { owner, lib } = await podcastLibrary(x);
    const show = await addShow(x, owner, lib);
    await settle(x);
    const eps = episodesOf(x, show.id) as { file_id: string }[];
    const nameOf = (fileId: string) =>
      one<{ key: string }>(x, "SELECT key FROM files WHERE id = ?", fileId).key.split("/").pop();
    const a = driveFiles(x, (f) => f.name === nameOf(eps[0]?.file_id as string))[0] as FakeFile;
    const b = driveFiles(x, (f) => f.name === nameOf(eps[1]?.file_id as string))[0] as FakeFile;
    a.appProperties = {}; // the mark is gone (edited in Drive)
    b.appProperties = { sb_podcast: "1", sb_library: "another-library" };
    // Expire everything and sweep (a streaming feed keeps the marks; a preserving "keep all" would not).
    const m = await x.e.api.patch(
      `/api/podcasts/${show.id}`,
      { storageMode: "stream" },
      { cookie: owner.cookie },
    );
    expect(m.statusCode, m.body).toBe(200);
    const c = await x.e.api.post(
      `/api/podcasts/${show.id}/preserved/clear`,
      { includePinned: true },
      { cookie: owner.cookie },
    );
    expect(c.statusCode, c.body).toBe(200);
    const res = await x.pods.preserve.sweep();
    expect(res.deleted).toBe(0);
    expect(a.trashed).toBe(false);
    expect(b.trashed).toBe(false);
    expect(x.e.fake.requests.some((r) => r.body.includes('"trashed":true'))).toBe(false);
    // The records go (the copies are not ours any more); the files stay in Drive.
    expect(rows(x, "SELECT id FROM files WHERE library_id = ?", lib)).toEqual([]);
    noDestructiveCalls(x);
  });

  it("the write guard refuses trashing a file that is not a recorded copy of a podcast library", async () => {
    const x = await mk();
    const { owner, lib, folder } = await podcastLibrary(x);
    const show = await addShow(x, owner, lib);
    await settle(x);
    const showFolder = driveFiles(
      x,
      (f) => f.parents.includes(folder.id) && f.mimeType === FOLDER,
    )[0] as FakeFile;
    const foreign = x.e.fake.addFile("mine.mp3", fx.mp3, { parents: [showFolder.id] });
    const writer = x.e.drive.uploads?.writer;
    if (!writer) throw new Error("no writer");
    const credentialId = one<{ c: string }>(
      x,
      "SELECT credential_id AS c FROM libraries WHERE id = ?",
      lib,
    ).c;
    const auth = { credentialId };
    await expect(writer.trashPodcastCopy(auth, lib, foreign.id)).rejects.toBeInstanceOf(
      DriveWriteRefusedError,
    );
    await expect(writer.trashPodcastCopy(auth, lib, showFolder.id)).rejects.toBeInstanceOf(
      DriveWriteRefusedError,
    );
    await expect(writer.trashPodcastCopy(auth, lib, folder.id)).rejects.toBeInstanceOf(
      DriveWriteRefusedError,
    );
    // An upload outside a recorded show folder is refused too.
    await expect(
      writer.startPodcastUpload(auth, lib, {
        name: "x.mp3",
        parentId: folder.id,
        mimeType: "audio/mpeg",
        size: 1,
        appProperties: { sb_podcast: "1", sb_library: lib },
      }),
    ).rejects.toBeInstanceOf(DriveWriteRefusedError);
    // Podcast writes are refused for a non-podcast library.
    const bookFolder = x.e.fake.addFolder("Books");
    const book = await x.e.library(owner, bookFolder, "Books", "book", "write");
    await expect(writer.trashPodcastCopy(auth, book.id, foreign.id)).rejects.toBeInstanceOf(
      DriveWriteRefusedError,
    );
    expect(foreign.trashed).toBe(false);
    expect(show.id).toBeTruthy();
  });

  it("removing a show keeps copies by default and trashes them with deletePreserved=1", async () => {
    const x = await mk();
    const { owner, lib } = await podcastLibrary(x);
    const s1 = await addShow(x, owner, lib);
    await settle(x);
    const copies = () =>
      driveFiles(x, (f) => f.appProperties.sb_podcast === "1" && f.mimeType !== FOLDER);
    expect(copies()).toHaveLength(2);
    const keep = await x.e.api.delete(`/api/podcasts/${s1.id}`, { cookie: owner.cookie });
    expect(keep.statusCode).toBe(204);
    expect(keep.headers["x-sb-preserved-kept"]).toBe("2");
    expect(copies().every((c) => !c.trashed)).toBe(true);

    const s2 = await addShow(x, owner, lib);
    await settle(x);
    const fresh = () => copies().filter((c) => !c.trashed);
    expect(fresh().length).toBe(4);
    const del = await x.e.api.delete(`/api/podcasts/${s2.id}?deletePreserved=1`, {
      cookie: owner.cookie,
    });
    expect(del.statusCode, del.body).toBe(204);
    // Only the second show's two copies went to the bin; the kept ones stay.
    expect(copies().filter((c) => c.trashed)).toHaveLength(2);
    noDestructiveCalls(x);
  });

  it("DELETE /api/libraries/:id removes rows only and never touches Drive", async () => {
    const x = await mk();
    const { owner, lib } = await podcastLibrary(x);
    await addShow(x, owner, lib);
    await settle(x);
    const before = x.e.fake.requests.length;
    const res = await x.e.api.delete(`/api/libraries/${lib}`, { cookie: owner.cookie });
    expect(res.statusCode, res.body).toBe(204);
    expect(x.e.fake.requests.length).toBe(before);
    expect(driveFiles(x, (f) => f.trashed)).toEqual([]);
    expect(rows(x, "SELECT id FROM libraries WHERE id = ?", lib)).toEqual([]);
  });
});

describe("disconnected connection", () => {
  it("falls back to the publisher, pauses preserve and retention, refuses pins (drive_read_only)", async () => {
    const x = await mk();
    const { owner, lib, connectionId } = await podcastLibrary(x);
    const show = await addShow(x, owner, lib, { storageMode: "preserve", backfill: 1 });
    await settle(x);
    const [saved, other] = episodesOf(x, show.id) as unknown as [
      { id: string; file_id: string },
      { id: string },
    ];
    expect(saved.file_id).not.toBeNull();
    const d = await x.e.api.delete(`/api/drive/connections/${connectionId}`, {
      cookie: owner.cookie,
    });
    expect(d.statusCode).toBe(200);
    const before = x.e.fake.requests.length;

    // Playback: the preserved copy is skipped, the publisher's enclosure plays.
    const s = await x.e.api.get(`/api/episodes/${saved.id}/stream`, { cookie: owner.cookie });
    expect(s.statusCode).toBe(200);
    expect(s.json().source).toBe("proxy"); // http enclosure on loopback: through the proxy
    const hits = pub.hitsOf("/a.mp3");
    const r = await x.e.api.get(`/api/episodes/${saved.id}/fetch`, {
      cookie: owner.cookie,
      headers: { range: "bytes=0-9" },
    });
    expect(r.statusCode).toBe(206);
    expect(r.rawPayload.equals(fx.mp3.subarray(0, 10))).toBe(true);
    expect(pub.hitsOf("/a.mp3")).toBe(hits + 1);

    // Preserve is paused: nothing is attempted, nothing reaches Google.
    x.e.opened.sqlite
      .prepare(
        "UPDATE episodes SET preserve_state = 'queued', preserve_next_at = NULL, preserve_attempts = 0 WHERE id = ?",
      )
      .run(other.id);
    await settle(x);
    expect(
      one<{ s: string; a: number }>(
        x,
        "SELECT preserve_state AS s, preserve_attempts AS a FROM episodes WHERE id = ?",
        other.id,
      ),
    ).toEqual({ s: "queued", a: 0 });

    // Pinning (a write) is refused with the Drive wording.
    const pin = await x.e.api.put(
      `/api/episodes/${other.id}/pin`,
      { pinned: true },
      { cookie: owner.cookie },
    );
    expect(pin.statusCode).toBe(409);
    expect(pin.json().error.code).toBe("drive_read_only");

    // Retention is paused as well.
    x.e.opened.sqlite
      .prepare("UPDATE episodes SET retention_expired_at = 1 WHERE id = ?")
      .run(saved.id);
    await x.pods.preserve.sweep();
    expect(
      one<{ f: string | null }>(x, "SELECT file_id AS f FROM episodes WHERE id = ?", saved.id).f,
    ).toBe(saved.file_id);
    expect(x.e.fake.requests.length).toBe(before);
  });
});

describe("sharing", () => {
  it("a granted user follows and plays; only the owner can make SoundBucket write into the Drive", async () => {
    const x = await mk();
    const { owner, lib } = await podcastLibrary(x);
    const show = await addShow(x, owner, lib);
    await settle(x);
    const friend = await x.e.user("friend");
    const g = await x.e.api.put(
      `/api/libraries/${lib}/grants/friend`,
      {},
      { cookie: owner.cookie },
    );
    expect(g.statusCode, g.body).toBe(200);
    // follow and play
    const f = await x.e.api.put(`/api/podcasts/${show.id}/follow`, {}, { cookie: friend.cookie });
    expect(f.statusCode).toBe(204);
    const ep = episodesOf(x, show.id)[0] as { id: string };
    const s = await x.e.api.get(`/api/episodes/${ep.id}/stream`, { cookie: friend.cookie });
    expect(s.json()).toMatchObject({ source: "proxy", url: `/api/episodes/${ep.id}/fetch` });
    const r = await x.e.api.get(`/api/episodes/${ep.id}/fetch`, {
      cookie: friend.cookie,
      headers: { range: "bytes=10-19" },
    });
    expect(r.statusCode).toBe(206);
    expect(r.rawPayload.equals(fx.mp3.subarray(10, 20))).toBe(true);

    const writesBefore = x.e.fake.requests.filter((q) => q.method !== "GET").length;
    // Adding a feed that saves episodes: refused for the grantee.
    const add = await addShow(x, friend, lib, { storageMode: "preserve" });
    expect(add.res.statusCode).toBe(403);
    expect(add.res.json().error.code).toBe("drive_owner_only");
    // A streaming feed is fine (no Drive write) ...
    const streamOnly = await addShow(x, friend, lib, { storageMode: "stream" });
    expect(streamOnly.res.statusCode, streamOnly.res.body).toBe(201);
    // ... but switching it to keep episodes, or deleting copies, is the owner's.
    const patch = await x.e.api.patch(
      `/api/podcasts/${streamOnly.id}`,
      { storageMode: "preserve" },
      { cookie: friend.cookie },
    );
    expect(patch.statusCode).toBe(403);
    expect(patch.json().error.code).toBe("drive_owner_only");
    const del = await x.e.api.delete(`/api/podcasts/${streamOnly.id}?deletePreserved=1`, {
      cookie: friend.cookie,
    });
    expect(del.statusCode).toBe(403);
    const pin = await x.e.api.put(
      `/api/episodes/${ep.id}/pin`,
      { pinned: true },
      { cookie: friend.cookie },
    );
    expect(pin.statusCode).toBe(403);
    await settle(x);
    expect(x.e.fake.requests.filter((q) => q.method !== "GET").length).toBe(writesBefore);
    // The grantee has no Drive connection of their own: every write used the owner's.
    expect(
      rows(x, "SELECT id FROM drive_credentials WHERE user_id = ?", friend.account.id),
    ).toEqual([]);
  });
});
