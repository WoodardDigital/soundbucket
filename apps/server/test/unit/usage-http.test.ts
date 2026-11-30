import { request } from "node:http";
import { AdminUsageResponse } from "@soundbucket/api";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { UsageEstimator } from "../../src/usage/estimate.js";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";
import { seedAlbum } from "../helpers/music-seed.js";

let env: MediaEnv | undefined;
afterEach(async () => {
  await env?.cleanup();
  env = undefined;
});

// The fake clock sits at 1.8e12; client times in the future are clamped, so stay well in the past.
const T0 = 1_800_000_000_000 - 3 * 3_600_000;
const SEC = 1000;
const payload = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

const progressBody = (over: Record<string, unknown> = {}) => ({
  positionMs: 0,
  durationMs: 120_000,
  isFinished: false,
  clientUpdatedAt: T0,
  deviceId: "dev-a",
  ...over,
});

/** Wait for a condition that settles after the response closes (usage is recorded at close). */
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 10));
}

/** Make a library look like Drive without a credential (the DB trigger forbids a plain UPDATE). */
function makeDrive(e: MediaEnv, libraryId: string): void {
  const sqlite = e.opened.sqlite;
  const triggers = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'libraries'")
    .all() as { name: string }[];
  for (const t of triggers) sqlite.exec(`DROP TRIGGER "${t.name}"`);
  sqlite.prepare("UPDATE libraries SET storage_type = 'gdrive' WHERE id = ?").run(libraryId);
}

async function setup() {
  env = makeMediaEnv();
  const e = env;
  const w = await e.world();
  const admin = await e.cookieFor(w.admin);
  const cookie = await e.cookieFor(w.listener);
  // Two files of 60 s: 6000 B (0.1 B/ms) then 12000 B (0.2 B/ms).
  const book = e.seed({
    libraryId: w.lib.id,
    sourceKey: "books/Rate/",
    title: "Rate",
    files: [
      { key: "books/Rate/a.mp3", size: 6000, durationMs: 60_000 },
      { key: "books/Rate/b.mp3", size: 12_000, durationMs: 60_000 },
    ],
  });
  // One hour at 1 B/ms, for the 15-minute cap.
  const long = e.seed({
    libraryId: w.lib.id,
    sourceKey: "books/Long/",
    title: "Long",
    files: [{ key: "books/Long/l.mp3", size: 3_600_000, durationMs: 3_600_000 }],
  });
  const forUser = (id: string) => e.usage.report().users.find((u) => u.userId === id);
  const estimated = () => forUser(w.listener.id)?.bySource.stream_estimated ?? 0;
  const put = (itemId: string, over: Record<string, unknown>) =>
    e.api.put(`/api/progress/books/${itemId}`, progressBody(over), { cookie });
  return { e, w, admin, cookie, book, long, forUser, estimated, put };
}

describe("GET /api/admin/usage", () => {
  it("is for server admins only", async () => {
    const s = await setup();
    const url = "/api/admin/usage";
    expect((await s.e.api.get(url)).statusCode).toBe(401);
    expect((await s.e.api.get(url, { cookie: s.cookie })).statusCode).toBe(403);
    expect((await s.e.api.get(url, { cookie: s.admin })).statusCode).toBe(200);
  });

  it("returns the documented shape with unflushed bytes included", async () => {
    const s = await setup();
    s.e.opened.sqlite
      .prepare("UPDATE users SET admin_label = 'Grandma' WHERE id = ?")
      .run(s.w.listener.id);
    s.e.usage.record(s.w.listener.id, "download", 700);
    s.e.usage.record(s.w.admin.id, "stream_proxied", 50);
    const res = await s.e.api.get("/api/admin/usage", { cookie: s.admin });
    const body = AdminUsageResponse.parse(res.json());
    expect(body.daily).toHaveLength(30);
    expect(body.overall).toMatchObject({
      today: 750,
      last7d: 750,
      last30d: 750,
      allTime: 750,
      bySource: { stream_proxied: 50, download: 700, podcast_proxy: 0, stream_estimated: 0 },
    });
    expect(body.users[0]).toMatchObject({
      userId: s.w.listener.id,
      username: "listener",
      adminLabel: "Grandma",
      today: 700,
    });
    expect(body.users.map((u) => u.last30d)).toEqual(
      [...body.users.map((u) => u.last30d)].sort((a, b) => b - a),
    );
  });
});

describe("estimated direct play: books", () => {
  it("counts a forward step at the bytes/ms of the file holding the position", async () => {
    const s = await setup();
    await s.put(s.book.itemId, { positionMs: 0, clientUpdatedAt: T0 });
    expect(s.estimated()).toBe(0); // the first write has no previous one to measure against
    await s.put(s.book.itemId, { positionMs: 30_000, clientUpdatedAt: T0 + 20 * SEC });
    expect(s.estimated()).toBe(3000); // 30 s x 0.1 B/ms, first file
    await s.put(s.book.itemId, { positionMs: 80_000, clientUpdatedAt: T0 + 45 * SEC });
    expect(s.estimated()).toBe(3000 + 50_000 * 0.2); // second file's rate at 80 s
  });

  it("ignores seeks, backward moves, stale writes and steps over twice the wall-clock gap", async () => {
    const s = await setup();
    await s.put(s.book.itemId, { positionMs: 10_000, clientUpdatedAt: T0 });
    await s.put(s.book.itemId, { positionMs: 100_000, clientUpdatedAt: T0 + 30 * SEC }); // seek
    await s.put(s.book.itemId, { positionMs: 5000, clientUpdatedAt: T0 + 60 * SEC }); // back
    const stale = await s.put(s.book.itemId, { positionMs: 9000, clientUpdatedAt: T0 + 10 * SEC });
    expect(stale.json().applied).toBe(false);
    expect(s.estimated()).toBe(0);
  });

  it("caps one step at 15 minutes", async () => {
    const s = await setup();
    const min = 60 * SEC;
    await s.put(s.long.itemId, { positionMs: 0, durationMs: 3_600_000, clientUpdatedAt: T0 });
    await s.put(s.long.itemId, {
      positionMs: 16 * min,
      durationMs: 3_600_000,
      clientUpdatedAt: T0 + 30 * min,
    });
    expect(s.estimated()).toBe(0); // 16 min is more than the cap
    await s.put(s.long.itemId, {
      positionMs: 31 * min,
      durationMs: 3_600_000,
      clientUpdatedAt: T0 + 60 * min,
    });
    expect(s.estimated()).toBe(15 * min); // exactly the cap, 1 B/ms
  });

  it("falls back to the whole book's rate when the file has no duration", async () => {
    const s = await setup();
    s.e.opened.db.run(sql`UPDATE files SET duration_ms = NULL WHERE key = 'books/Rate/a.mp3'`);
    await s.put(s.book.itemId, { positionMs: 0, clientUpdatedAt: T0 });
    await s.put(s.book.itemId, { positionMs: 20_000, clientUpdatedAt: T0 + 15 * SEC });
    // total size 18000 B over the item's 120 s = 0.15 B/ms
    expect(s.estimated()).toBe(3000);
  });

  it("skips writes the client says were played from an offline copy", async () => {
    const s = await setup();
    await s.put(s.book.itemId, { positionMs: 0, clientUpdatedAt: T0 });
    await s.put(s.book.itemId, {
      positionMs: 10_000,
      clientUpdatedAt: T0 + 10 * SEC,
      streamed: false,
    });
    expect(s.estimated()).toBe(0);
    await s.put(s.book.itemId, {
      positionMs: 20_000,
      clientUpdatedAt: T0 + 20 * SEC,
      streamed: true,
    });
    expect(s.estimated()).toBe(1000);
    // Missing means streamed (old clients).
    await s.put(s.book.itemId, { positionMs: 30_000, clientUpdatedAt: T0 + 30 * SEC });
    expect(s.estimated()).toBe(2000);
  });

  it("rejects a non-boolean streamed flag", async () => {
    const s = await setup();
    const r = await s.put(s.book.itemId, { streamed: "no" });
    expect(r.statusCode).toBe(400);
  });

  it("does not estimate Google Drive libraries (those are measured exactly)", async () => {
    const s = await setup();
    makeDrive(s.e, s.w.lib.id);
    await s.put(s.book.itemId, { positionMs: 0, clientUpdatedAt: T0 });
    await s.put(s.book.itemId, { positionMs: 30_000, clientUpdatedAt: T0 + 20 * SEC });
    expect(s.estimated()).toBe(0);
  });

  it("counts each progress entry of a /api/sync batch, honouring streamed", async () => {
    const s = await setup();
    await s.put(s.book.itemId, { positionMs: 0, clientUpdatedAt: T0 });
    await s.put(s.long.itemId, { positionMs: 0, durationMs: 3_600_000, clientUpdatedAt: T0 });
    const res = await s.e.api.post(
      "/api/sync",
      {
        progress: [
          {
            itemId: s.book.itemId,
            ...progressBody({ positionMs: 30_000, clientUpdatedAt: T0 + 20 * SEC }),
          },
          {
            itemId: s.long.itemId,
            ...progressBody({
              positionMs: 60_000,
              durationMs: 3_600_000,
              clientUpdatedAt: T0 + 40 * SEC,
              streamed: false,
            }),
          },
        ],
      },
      { cookie: s.cookie },
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().progress.map((p: { applied: boolean }) => p.applied)).toEqual([true, true]);
    expect(s.estimated()).toBe(3000);
  });
});

describe("estimated direct play: music", () => {
  async function withTrack() {
    const s = await setup();
    const music = s.e.svc.libraries.create({ name: "Music", kind: "music", prefix: "music/" });
    s.e.svc.libraries.setGrant({ libraryId: music.id, userId: s.w.listener.id, role: "listener" });
    const album = seedAlbum(s.e, {
      libraryId: music.id,
      tracks: [{ title: "Long", durationMs: 100_000 }],
    }); // 1000 B over 100 s = 0.01 B/ms
    const play = (over: Record<string, unknown> = {}) => ({
      clientId: `c-${Math.random()}`,
      trackId: album.trackIds[0] as string,
      contextType: null,
      contextId: null,
      startedAt: s.e.clock.t - 1000,
      listenedMs: 50_000,
      deviceId: "dev",
      ...over,
    });
    return { ...s, music, album, play };
  }

  it("adds listenedMs x the file's bytes/ms for a recorded play", async () => {
    const s = await withTrack();
    const r = await s.e.api.post("/api/plays", s.play(), { cookie: s.cookie });
    expect(r.statusCode, r.body).toBe(200);
    expect(s.estimated()).toBe(500);
    // A replay of the same clientId records nothing and adds nothing.
    const body = s.play({ clientId: "same" });
    await s.e.api.post("/api/plays", body, { cookie: s.cookie });
    await s.e.api.post("/api/plays", body, { cookie: s.cookie });
    expect(s.estimated()).toBe(1000);
  });

  it("skips streamed:false, plays below the threshold and Drive libraries", async () => {
    const s = await withTrack();
    await s.e.api.post("/api/plays", s.play({ streamed: false }), { cookie: s.cookie });
    const low = await s.e.api.post("/api/plays", s.play({ listenedMs: 1000 }), {
      cookie: s.cookie,
    });
    expect(low.statusCode).toBe(400);
    makeDrive(s.e, s.music.id);
    await s.e.api.post("/api/plays", s.play(), { cookie: s.cookie });
    expect(s.estimated()).toBe(0);
  });

  it("counts plays inside /api/sync", async () => {
    const s = await withTrack();
    const res = await s.e.api.post(
      "/api/sync",
      { plays: [s.play({ clientId: "a" }), s.play({ clientId: "b", streamed: false })] },
      { cookie: s.cookie },
    );
    expect(res.statusCode, res.body).toBe(200);
    expect(s.estimated()).toBe(500);
  });
});

describe("estimated direct play: episodes", () => {
  it("counts only an episode with a preserved copy in S3", async () => {
    const s = await setup();
    const { e, w } = s;
    const pod = e.svc.libraries.create({ name: "Pods", kind: "podcast", prefix: "pods/" });
    e.svc.libraries.setGrant({ libraryId: pod.id, userId: w.listener.id, role: "listener" });
    const db = e.opened.db;
    db.run(
      sql`INSERT INTO items (id, library_id, kind, source_key, title, sort_title, duration_ms, fingerprint, added_at, updated_at) VALUES ('pod1', ${pod.id}, 'podcast', 'pods/p/', 'P', 'p', 0, 'fp', ${e.clock.t}, ${e.clock.t})`,
    );
    db.run(
      sql`INSERT INTO podcasts (item_id, feed_url, feed_url_hash, created_at) VALUES ('pod1', 'https://x.test/feed', 'h', ${e.clock.t})`,
    );
    db.run(
      sql`INSERT INTO files (id, library_id, key, etag, size, mime, duration_ms, probe_status, first_seen_at) VALUES ('f1', ${pod.id}, 'pods/p/e1.mp3', 'e', 5000, 'audio/mpeg', 100000, 'ok', ${e.clock.t})`,
    );
    const ep = (id: string, fileId: string | null) =>
      db.run(
        sql`INSERT INTO episodes (id, podcast_item_id, guid, title, pub_date, enclosure_url, media_kind, duration_ms, file_id, first_seen_at, updated_at) VALUES (${id}, 'pod1', ${id}, ${id}, ${e.clock.t}, 'https://x.test/a.mp3', 'audio', 100000, ${fileId}, ${e.clock.t}, ${e.clock.t})`,
      );
    ep("with-copy", "f1");
    ep("no-copy", null);
    // The route's progress write calls this estimator for targetType "episode".
    const est = new UsageEstimator(db, e.usage);
    const step = (id: string, streamed?: boolean) =>
      est.progress(
        w.listener.id,
        "episode",
        id,
        { positionMs: 0, clientUpdatedAt: T0 },
        { positionMs: 20_000, clientUpdatedAt: T0 + 15 * SEC },
        streamed,
      );
    step("no-copy"); // publisher-only: not our bandwidth
    expect(s.estimated()).toBe(0);
    step("with-copy", false);
    expect(s.estimated()).toBe(0);
    step("with-copy");
    expect(s.estimated()).toBe(1000); // 20 s x 0.05 B/ms (5000 B over 100 s)
    makeDrive(e, pod.id);
    step("with-copy");
    expect(s.estimated()).toBe(1000);
  });
});

describe("exact meter: download proxy", () => {
  async function withFile() {
    const s = await setup();
    const f = s.e.seed({
      libraryId: s.w.lib.id,
      sourceKey: "books/D/",
      title: "D",
      files: [{ key: "books/D/d.mp3", size: payload.length, etag: "abc" }],
    });
    s.e.store.objects.set("books/D/d.mp3", payload);
    const url = `/api/items/${f.itemId}/files/${f.fileIds[0]}/download`;
    const bySource = () => s.forUser(s.w.listener.id)?.bySource;
    return { ...s, url, bySource };
  }

  it("counts the whole body and a Range as the bytes actually sent, as 'download'", async () => {
    const s = await withFile();
    const full = await s.e.api.get(s.url, { cookie: s.cookie });
    expect(full.rawPayload.length).toBe(1000);
    await until(() => s.bySource()?.download === 1000);
    expect(s.bySource()?.download).toBe(1000);
    const part = await s.e.api.get(s.url, { cookie: s.cookie, headers: { range: "bytes=10-19" } });
    expect(part.statusCode).toBe(206);
    const tail = await s.e.api.get(s.url, { cookie: s.cookie, headers: { range: "bytes=-5" } });
    expect(tail.rawPayload.length).toBe(5);
    await until(() => s.bySource()?.download === 1015);
    expect(s.bySource()?.download).toBe(1000 + 10 + 5);
    expect(s.bySource()?.stream_proxied).toBe(0);
    // Refused, unsatisfiable and HEAD requests move no bytes.
    await s.e.api.get(s.url, { cookie: s.cookie, headers: { range: "bytes=5000-" } });
    await s.e.app.inject({ method: "HEAD", url: s.url, headers: { cookie: s.cookie } });
    expect(s.bySource()?.download).toBe(1015);
    // Attributed to the requester only.
    expect(s.forUser(s.w.admin.id)?.allTime).toBe(0);
  });

  it("is exposed as sb_served_bytes_total{source} without any user label", async () => {
    const s = await withFile();
    await s.e.api.get(s.url, { cookie: s.cookie });
    await until(() => s.bySource()?.download === 1000);
    const text = await s.e.metrics.registry.metrics();
    expect(text).toMatch(/^sb_served_bytes_total\{source="download"\} 1000$/m);
    expect(text).not.toContain(s.w.listener.id);
  });

  it("counts what was sent when the client aborts, not the whole file", async () => {
    const s = await withFile();
    s.e.store.hold = { first: 100 };
    await s.e.app.listen({ port: 0, host: "127.0.0.1" });
    const port = (s.e.app.server.address() as { port: number }).port;
    await new Promise<void>((resolve) => {
      const req = request(
        { host: "127.0.0.1", port, path: s.url, headers: { cookie: s.cookie } },
        (res) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on("error", () => undefined);
      req.end();
    });
    await until(() => (s.bySource()?.download ?? 0) > 0);
    const sent = s.bySource()?.download ?? 0;
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThanOrEqual(100);
  });
});
