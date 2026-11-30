import { rmSync } from "node:fs";
import { PodcastDetail, PodcastsResponse, StorageSummary } from "@soundbucket/api";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { users } from "../../src/db/schema.js";
import { usedBytes } from "../../src/uploads/quota.js";
import {
  feedXml,
  makePodcastEnv,
  makePodcastFixtures,
  type PodcastEnv,
  type PodcastFixtures,
  Publisher,
} from "../helpers/podcast-env.js";

const DAY = 86_400_000;
let pub: Publisher;
let fx: PodcastFixtures;
const envs: PodcastEnv[] = [];
let seq = 0;

beforeAll(async () => {
  fx = makePodcastFixtures();
  pub = await new Publisher().start();
  pub.file("/a.mp3", fx.mp3).file("/b.mp3", fx.mp3b);
});
afterAll(async () => {
  await pub.close();
});
afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.pods.idle().catch(() => undefined);
    e.cleanup();
    rmSync(e.dataDir, { recursive: true, force: true });
  }
});
const mk = (o: Parameters<typeof makePodcastEnv>[0] = {}) => {
  const e = makePodcastEnv(o);
  envs.push(e);
  return e;
};
type World = Awaited<ReturnType<PodcastEnv["world"]>>;

const setAllowance = (e: PodcastEnv, userId: string, maxStorageBytes: number) =>
  e.opened.db.update(users).set({ maxStorageBytes }).where(eq(users.id, userId)).run();

/** Publish a two-episode feed and POST it as `cookie`. */
async function add(
  e: PodcastEnv,
  cookie: string,
  extra: object = {},
  libraryId?: string,
  w?: World,
) {
  const path = `/adders-${++seq}.xml`;
  pub.feed(path, () =>
    feedXml({
      title: `Show ${seq}`,
      items: [
        {
          guid: "g1",
          title: "Ep 1",
          pubDate: e.clock.t - DAY,
          url: pub.url("/a.mp3"),
          duration: "0:03",
        },
        {
          guid: "g2",
          title: "Ep 2",
          pubDate: e.clock.t - 2 * DAY,
          url: pub.url("/b.mp3"),
          duration: "0:03",
        },
      ],
    }),
  );
  return e.api.post(
    "/api/podcasts",
    { libraryId: libraryId ?? w?.lib.id, feedUrl: pub.url(path), ...extra },
    { cookie },
  );
}

describe("who may add and manage feeds", () => {
  it("lets a listener add a stream feed and manage it; others never see its URL or errors", async () => {
    const e = mk();
    const w = await e.world();
    const res = await add(e, w.cookies.listener, {}, w.lib.id);
    expect(res.statusCode, res.body).toBe(201);
    const d = PodcastDetail.parse(res.json());
    expect(d.canManage).toBe(true);
    expect(d.feedUrl).not.toBeNull();
    expect(e.opened.sqlite.prepare("SELECT added_by FROM podcasts").get()).toEqual({
      added_by: w.listener.id,
    });

    // another listener: read only, nothing secret
    const other = PodcastDetail.parse(
      (await e.api.get(`/api/podcasts/${d.id}`, { cookie: w.cookies.noDl })).json(),
    );
    expect(other.canManage).toBe(false);
    expect(other.feedUrl).toBeNull();
    expect(other.lastError).toBeNull();
    expect(other.consecutiveFailures).toBeNull();
    expect(other.storageFullCount).toBeNull();
    // ...and cannot touch it
    expect(
      (await e.api.patch(`/api/podcasts/${d.id}`, { keepVideo: true }, { cookie: w.cookies.noDl }))
        .statusCode,
    ).toBe(403);
    expect(
      (await e.api.delete(`/api/podcasts/${d.id}`, { cookie: w.cookies.noDl })).statusCode,
    ).toBe(403);
    expect(
      (await e.api.post(`/api/podcasts/${d.id}/refresh`, {}, { cookie: w.cookies.noDl }))
        .statusCode,
    ).toBe(403);

    // the adder patches, refreshes and removes their own feed
    expect(
      (
        await e.api.patch(
          `/api/podcasts/${d.id}`,
          { keepVideo: true },
          { cookie: w.cookies.listener },
        )
      ).statusCode,
    ).toBe(200);
    expect(
      (await e.api.post(`/api/podcasts/${d.id}/refresh`, {}, { cookie: w.cookies.listener }))
        .statusCode,
    ).toBe(202);
    expect(
      (await e.api.delete(`/api/podcasts/${d.id}`, { cookie: w.cookies.listener })).statusCode,
    ).toBe(204);
  });

  it("keeps a listener from a feed added by someone else, and admins manage every feed", async () => {
    const e = mk();
    const w = await e.world();
    const mine = PodcastDetail.parse((await add(e, w.cookies.libAdmin, {}, w.lib.id)).json());
    expect(
      (
        await e.api.patch(
          `/api/podcasts/${mine.id}`,
          { keepVideo: true },
          { cookie: w.cookies.listener },
        )
      ).statusCode,
    ).toBe(403);
    const theirs = PodcastDetail.parse((await add(e, w.cookies.listener, {}, w.lib.id)).json());
    for (const cookie of [w.cookies.libAdmin, w.cookies.admin]) {
      expect(
        (await e.api.patch(`/api/podcasts/${theirs.id}`, { keepVideo: true }, { cookie }))
          .statusCode,
      ).toBe(200);
    }
    // a library with no grant stays invisible
    expect((await add(e, w.cookies.outsider, {}, w.lib.id)).statusCode).toBe(404);
  });

  it("treats existing feeds (no adder) as admin-managed", async () => {
    const e = mk();
    const w = await e.world();
    const d = PodcastDetail.parse((await add(e, w.cookies.listener, {}, w.lib.id)).json());
    e.opened.sqlite.prepare("UPDATE podcasts SET added_by = NULL").run();
    expect(
      (
        await e.api.patch(
          `/api/podcasts/${d.id}`,
          { keepVideo: true },
          { cookie: w.cookies.listener },
        )
      ).statusCode,
    ).toBe(403);
    const seen = PodcastDetail.parse(
      (await e.api.get(`/api/podcasts/${d.id}`, { cookie: w.cookies.listener })).json(),
    );
    expect(seen.feedUrl).toBeNull();
  });
});

describe("saved episodes and the adder's allowance", () => {
  it("refuses preserve for a listener with no allowance, but stream stays open", async () => {
    const e = mk();
    const w = await e.world();
    const res = await add(e, w.cookies.listener, { storageMode: "preserve" }, w.lib.id);
    expect([res.statusCode, res.json().error.code]).toEqual([403, "no_storage_allowance"]);
    expect(e.opened.sqlite.prepare("SELECT count(*) n FROM podcasts").get()).toEqual({ n: 0 });
    expect((await add(e, w.cookies.listener, { storageMode: "stream" }, w.lib.id)).statusCode).toBe(
      201,
    );
    const caps = PodcastsResponse.parse(
      (await e.api.get("/api/podcasts", { cookie: w.cookies.listener })).json(),
    ).capabilities;
    expect(caps).toMatchObject({ preserve: false, preserveReason: "no_allowance" });
  });

  it("refuses preserve on a read-only bucket before the allowance is looked at", async () => {
    const e = mk({ readOnly: true });
    const w = await e.world();
    setAllowance(e, w.listener.id, 10 * 1024 * 1024);
    const res = await add(e, w.cookies.listener, { storageMode: "preserve" }, w.lib.id);
    expect([res.statusCode, res.json().error.code]).toEqual([409, "bucket_read_only"]);
    const caps = PodcastsResponse.parse(
      (await e.api.get("/api/podcasts", { cookie: w.cookies.listener })).json(),
    ).capabilities;
    expect(caps).toMatchObject({ preserve: false, preserveReason: "read_only" });
  });

  it("switching a feed to preserve needs the adder's allowance too", async () => {
    const e = mk();
    const w = await e.world();
    const d = PodcastDetail.parse((await add(e, w.cookies.listener, {}, w.lib.id)).json());
    const no = await e.api.patch(
      `/api/podcasts/${d.id}`,
      { storageMode: "preserve" },
      { cookie: w.cookies.listener },
    );
    expect([no.statusCode, no.json().error.code]).toEqual([403, "no_storage_allowance"]);
    setAllowance(e, w.listener.id, 10 * 1024 * 1024);
    expect(
      (
        await e.api.patch(
          `/api/podcasts/${d.id}`,
          { storageMode: "preserve" },
          { cookie: w.cookies.listener },
        )
      ).statusCode,
    ).toBe(200);
  });

  it("counts saved bytes against the adder and skips what no longer fits, without retrying", async () => {
    const e = mk();
    const w = await e.world();
    // room for the first file only
    setAllowance(e, w.listener.id, fx.mp3.length + 100);
    const res = await add(
      e,
      w.cookies.listener,
      { storageMode: "preserve", backfill: 2 },
      w.lib.id,
    );
    expect(res.statusCode, res.body).toBe(201);
    const d = PodcastDetail.parse(res.json());
    await e.pods.preserve.runWorker();

    const eps = e.opened.sqlite
      .prepare("SELECT title, preserve_state, preserve_error, file_id FROM episodes ORDER BY title")
      .all() as {
      title: string;
      preserve_state: string;
      preserve_error: string | null;
      file_id: string | null;
    }[];
    const done = eps.filter((x) => x.file_id !== null);
    const skipped = eps.filter((x) => x.preserve_error === "storage_full");
    expect(done).toHaveLength(1);
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ preserve_state: "failed", file_id: null });
    expect(usedBytes(e.opened.db, w.listener.id)).toBe(
      (e.opened.sqlite.prepare("SELECT sum(size) s FROM files").get() as { s: number }).s,
    );
    expect(usedBytes(e.opened.db, w.listener.id)).toBeGreaterThan(0);

    const detail = PodcastDetail.parse(
      (await e.api.get(`/api/podcasts/${d.id}`, { cookie: w.cookies.listener })).json(),
    );
    expect(detail.storageFullCount).toBe(1);
    expect(detail.preservedCount).toBe(1);

    // the skipped episode is not picked up again by the worker (it is failed, not queued)
    const uploadsBefore = e.store.calls.length;
    await e.pods.preserve.runWorker();
    expect(e.store.calls.length).toBe(uploadsBefore);

    // the account now reads full
    const caps = PodcastsResponse.parse(
      (await e.api.get("/api/podcasts", { cookie: w.cookies.listener })).json(),
    ).capabilities;
    expect(caps.storage?.usedBytes).toBe(usedBytes(e.opened.db, w.listener.id));
    expect(caps.preserve).toBe(true); // 100 spare bytes still count as room
  });

  it("does not limit server admins", async () => {
    const e = mk();
    const w = await e.world();
    const res = await add(e, w.cookies.admin, { storageMode: "preserve", backfill: 2 }, w.lib.id);
    expect(res.statusCode, res.body).toBe(201);
    await e.pods.preserve.runWorker();
    const n = e.opened.sqlite
      .prepare("SELECT count(*) n FROM episodes WHERE file_id IS NOT NULL")
      .get() as { n: number };
    expect(n.n).toBe(2);
    const caps = PodcastsResponse.parse(
      (await e.api.get("/api/podcasts", { cookie: w.cookies.admin })).json(),
    ).capabilities;
    expect(caps).toMatchObject({ preserve: true, preserveReason: null, storage: null });
  });
});

describe("GET /api/storage/summary", () => {
  function seedFiles(e: PodcastEnv, rows: [libraryId: string, size: number, missing?: number][]) {
    const ins = e.opened.sqlite.prepare(
      "INSERT INTO files (id, library_id, key, size, probe_status, first_seen_at, missing_since) VALUES (?, ?, ?, ?, 'ok', 1, ?)",
    );
    rows.forEach(([lib, size, missing], i) => {
      ins.run(`f${i}`, lib, `k${i}`, size, missing ?? null);
    });
  }

  it("scopes by role: members see their libraries, admins see all plus the total", async () => {
    const e = mk();
    const w = await e.world();
    seedFiles(e, [
      [w.lib.id, 1000],
      [w.lib.id, 500],
      [w.lib.id, 9999, 5], // missing: not counted
      [w.lib2.id, 2000],
      [w.books.id, 4000],
    ]);
    const get = async (cookie?: string) =>
      e.api.get("/api/storage/summary", cookie ? { cookie } : undefined);
    expect((await get()).statusCode).toBe(401);

    const listener = StorageSummary.parse((await get(w.cookies.listener)).json());
    expect(listener.libraries).toEqual([
      { id: w.lib.id, name: "Pods", kind: "podcast", bytes: 1500, itemCount: 0, storage: "s3" },
    ]);
    expect(listener.allowance).toEqual({ usedBytes: 0, maxBytes: 0 });
    expect(listener).not.toHaveProperty("totalBytes");

    expect(StorageSummary.parse((await get(w.cookies.outsider)).json()).libraries).toEqual([]);

    const admin = StorageSummary.parse((await get(w.cookies.admin)).json());
    expect(admin.libraries.map((l) => [l.name, l.bytes]).sort()).toEqual([
      ["Books", 4000],
      ["More Pods", 2000],
      ["Pods", 1500],
    ]);
    expect(admin.totalBytes).toBe(7500);
    expect(admin.totalsByStorage).toEqual({ s3: 7500, gdrive: 0 });
    expect(admin.allowance).toBeNull();
  });

  it("says where each library lives and splits the admin total by storage", async () => {
    const e = mk();
    const w = await e.world();
    // Mark one library as a Google Drive library; sizes come from the files table either way.
    // The schema's triggers want an owner and a credential on a Drive library.
    e.opened.sqlite
      .prepare(
        "INSERT INTO drive_credentials (id, user_id, mode, label, scope_level, status, created_at, updated_at) VALUES ('cred-1', ?, 'service_account', 'SA', 'file', 'connected', 1, 1)",
      )
      .run(w.admin.id);
    e.opened.sqlite
      .prepare(
        "UPDATE libraries SET storage_type = 'gdrive', owner_user_id = ?, credential_id = 'cred-1' WHERE id = ?",
      )
      .run(w.admin.id, w.lib2.id);
    seedFiles(e, [
      [w.lib.id, 1000],
      [w.lib2.id, 2000],
      [w.lib2.id, 300, 7], // missing: not counted
      [w.books.id, 4000],
    ]);
    const admin = StorageSummary.parse(
      (await e.api.get("/api/storage/summary", { cookie: w.cookies.admin })).json(),
    );
    const byName = Object.fromEntries(admin.libraries.map((l) => [l.name, l.storage]));
    expect(byName).toEqual({ Pods: "s3", "More Pods": "gdrive", Books: "s3" });
    expect(admin.totalBytes).toBe(7000);
    expect(admin.totalsByStorage).toEqual({ s3: 5000, gdrive: 2000 });
  });

  it("reports the caller's own used and max bytes (uploads plus saved episodes)", async () => {
    const e = mk();
    const w = await e.world();
    setAllowance(e, w.listener.id, 1_000_000);
    const res = await add(
      e,
      w.cookies.listener,
      { storageMode: "preserve", backfill: 1 },
      w.lib.id,
    );
    expect(res.statusCode, res.body).toBe(201);
    await e.pods.preserve.runWorker();
    const s = StorageSummary.parse(
      (await e.api.get("/api/storage/summary", { cookie: w.cookies.listener })).json(),
    );
    expect(s.allowance?.maxBytes).toBe(1_000_000);
    expect(s.allowance?.usedBytes).toBeGreaterThan(0);
    expect(s.libraries[0]?.bytes).toBe(s.allowance?.usedBytes);
    expect(s.libraries[0]?.itemCount).toBe(1);
  });
});
