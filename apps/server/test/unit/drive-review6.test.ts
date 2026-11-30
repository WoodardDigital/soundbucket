/**
 * Regression tests for the REVIEW6 findings that live below the HTTP layer: the block cache, the probe
 * proxy, the playback reader and the changes-feed sync. Tiny fixtures, no real network.
 */
import { mkdtempSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { BlockCache } from "../../src/drive/blockcache.js";
import { DriveLimiter } from "../../src/drive/limiter.js";
import { ProbeProxy, type ProbeSource } from "../../src/drive/probe-proxy.js";
import { createReader } from "../../src/drive/reader.js";
import { createDriveSync } from "../../src/drive/sync.js";
import type { NodeRow } from "../../src/drive/tree.js";
import { GoogleError } from "../../src/google/errors.js";
import { HttpError } from "../../src/http/errors.js";
import { type DriveMediaEnv, makeDriveMediaEnv } from "../helpers/drive-media-env.js";

const dir = () => mkdtempSync(join(tmpdir(), "sb-r6-"));
const bid = (index: number, libraryId = "L", fileId = "f1") => ({
  libraryId,
  fileId,
  md5: "m1",
  index,
});
const slurp = async (s: Readable) => {
  const out: Buffer[] = [];
  for await (const c of s) out.push(c as Buffer);
  return Buffer.concat(out);
};

describe("block cache races (finding 5)", () => {
  it("a put that began before a library purge does not land afterwards", async () => {
    const d = dir();
    const c = new BlockCache({ dir: d, maxBytes: 1000, blockBytes: 10 });
    const pending = c.put(bid(0), Buffer.alloc(10, 1)); // reserved, write in flight
    c.purgeLibrary("L");
    expect(await pending).toBe(false);
    expect(c.has(bid(0))).toBe(false);
    expect(c.bytes).toBe(0);
    expect(c.libraryDirExists("L")).toBe(false);
    // A later put (a new generation) works again.
    expect(await c.put(bid(1), Buffer.alloc(10, 2))).toBe(true);
  });

  it("evicting a block under an open reader does not cut that reader short", async () => {
    const c = new BlockCache({ dir: dir(), maxBytes: 20, blockBytes: 10 });
    expect(await c.put(bid(0), Buffer.from("0123456789"))).toBe(true);
    const reader = c.open(bid(0), 0, 9) as Readable; // handed out, not yet consumed
    expect(await c.put(bid(1), Buffer.alloc(10, 1))).toBe(true);
    expect(await c.put(bid(2), Buffer.alloc(10, 2))).toBe(true); // evicts block 0 from disk
    expect(c.has(bid(0))).toBe(false);
    expect((await slurp(reader)).toString()).toBe("0123456789");
  });
});

describe("probe proxy (findings 2 and 14, spec 6a.16)", () => {
  let proxy: ProbeProxy | null = null;
  afterEach(async () => {
    await proxy?.stop();
  });
  const t = 0;
  const data = Buffer.from("0123456789abcdef");
  let fileId = "id1";
  let md5: string | null = "m1";
  const source = (read?: ProbeSource["read"]): ProbeSource => ({
    stat: (k) => (k === "lib/a.mp3" ? { size: data.length, etag: md5, fileId } : null),
    read:
      read ??
      (async (_k, o) => ({
        body: Readable.from([data.subarray(o.start, o.end + 1)]),
        length: o.end - o.start + 1,
      })),
  });
  const call = (path: string) =>
    new Promise<number>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: (proxy as ProbeProxy).boundPort, path },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end();
    });
  const start = async (src: ProbeSource) => {
    proxy = new ProbeProxy({ sourceFor: () => src, now: () => t });
    await proxy.start();
    return proxy;
  };

  it("spends its request budget, then answers 404", async () => {
    const p = await start(source());
    const g = p.register("L", "lib/a.mp3");
    const path = new URL(g.url).pathname;
    for (let i = 0; i < 500; i++) expect(await call(path)).toBe(200);
    expect(await call(path)).toBe(404);
    expect(p.activeTokens).toBe(0);
  });

  it("a token is bound to the file and version it was issued for", async () => {
    fileId = "id1";
    md5 = "m1";
    const p = await start(source());
    const g = p.register("L", "lib/a.mp3", { fileId: "id1", md5: "m1" });
    const path = new URL(g.url).pathname;
    expect(await call(path)).toBe(200);
    fileId = "id2"; // the node at that key was replaced mid-probe
    expect(await call(path)).toBe(404);
    fileId = "id1";
    md5 = "m2"; // same id, new content
    expect(await call(path)).toBe(404);
    md5 = "m1";
    expect(await call(path)).toBe(200);
  });

  it("a busy library is 503, not a bad gateway", async () => {
    const busy = source(async () => {
      throw new HttpError(429, "too_many_streams", "busy");
    });
    const p = await start(busy);
    const g = p.register("L", "lib/a.mp3");
    expect(await call(new URL(g.url).pathname)).toBe(503);
  });
});

describe("playback reader (findings 2, 8, 9)", () => {
  const node = (id: string, size: number, md5: string | null = "m1"): NodeRow => ({
    fileId: id,
    parentId: "root",
    name: `${id}.mp3`,
    mime: "audio/mpeg",
    size,
    md5,
    modified: 1,
    created: 1,
    trashed: false,
  });
  const body = Buffer.from("0123456789abcdef");
  const media = (headers: Record<string, string>, status = 206) => {
    return async (_a: unknown, _id: string, o: { range?: string }) => {
      const m = /bytes=(\d+)-(\d+)/.exec(o.range ?? "");
      const a = m ? Number(m[1]) : 0;
      const z = m ? Number(m[2]) : body.length - 1;
      const b = Readable.from([body.subarray(a, z + 1)]);
      return { status, headers, body: b, destroy: () => b.destroy() };
    };
  };
  const make = (opts: {
    media: ReturnType<typeof media>;
    size?: (id: string) => string;
    perLibrary?: number;
    cacheBytes?: number;
  }) => {
    const limiter = new DriveLimiter({ perUser: 6, perLibrary: opts.perLibrary ?? 4, global: 16 });
    const cache = new BlockCache({ dir: dir(), maxBytes: opts.cacheBytes ?? 0, blockBytes: 8 });
    const purged: string[] = [];
    const reader = createReader({
      api: {
        getFile: async (_a: unknown, id: string) => ({
          id,
          // File "a" has no checksum (a Google-native or odd file); every other one does.
          ...(id === "a" ? {} : { md5Checksum: "m1" }),
          size: opts.size ? opts.size(id) : String(body.length),
          trashed: false,
        }),
        media: opts.media,
      } as never,
      sync: { removeNode: () => undefined, updateContent: () => undefined } as never,
      cache,
      limiter,
      now: () => 1000,
    });
    return { reader, limiter, cache, purged };
  };
  const target = (n: NodeRow) => ({ libraryId: "L", credentialId: "c", node: n });

  it("a probe read waits for an upstream slot; playback still fails fast with 429", async () => {
    const { reader, limiter } = make({
      media: media({ "content-range": "bytes 0-15/16" }),
      perLibrary: 1,
    });
    const held = limiter.upstream("L") as () => void;
    await expect(reader.read(target(node("a", 16)), { start: 0, end: 15 })).rejects.toMatchObject({
      status: 429,
    });
    setTimeout(held, 120);
    const out = await reader.read(target(node("a", 16)), {
      start: 0,
      end: 15,
      waitForSlot: true,
    });
    expect((await slurp(out.body)).toString()).toBe(body.toString());
    expect(limiter.upstreamOpen("L")).toBe(0);
  });

  it("a file that changed under the fetch is refused and nothing is cached under the old md5", async () => {
    // Cached node says 16 bytes, Google now answers for a 20-byte version.
    const { reader, cache } = make({
      media: media({ "content-range": "bytes 0-15/20" }),
      cacheBytes: 1024,
    });
    const out = await reader.read(target(node("a", 16)), { start: 0, end: 15 }).then(
      (r) => slurp(r.body),
      (e) => e,
    );
    expect(out).toBeInstanceOf(GoogleError);
    expect(cache.blocks).toBe(0);
  });

  it("a file without an md5 is streamed but never cached", async () => {
    const { reader, cache } = make({
      media: media({ "content-range": "bytes 0-15/16" }),
      cacheBytes: 1024,
    });
    const r = await reader.read(target(node("a", 16, null)), { start: 0, end: 15 });
    expect((await slurp(r.body)).toString()).toBe(body.toString());
    expect(cache.blocks).toBe(0);
    // With an md5 the same bytes are cached.
    const r2 = await reader.read(target(node("b", 16)), { start: 0, end: 15 });
    await slurp(r2.body);
    expect(cache.blocks).toBeGreaterThan(0);
  });

  it("its per-file bookkeeping stays bounded", async () => {
    const { reader } = make({ media: media({}), size: () => "0" });
    for (let i = 0; i < 700; i++) await reader.read(target(node(`f${i}`, 0)), { start: 0, end: 0 });
    const s = reader.mapSizes();
    expect(s.verified).toBeLessThanOrEqual(512);
    expect(s.lastEnd).toBeLessThanOrEqual(512);
    expect(s.quota).toBeLessThanOrEqual(512);
  });
});

describe("changes feed (findings 4 and 16)", () => {
  let e: DriveMediaEnv;
  afterEach(async () => {
    await e?.cleanup();
  });
  const OK_PROBE = async () => ({
    ok: true as const,
    result: {
      durationMs: 60_000,
      bitrate: 32_000,
      codec: "mp3",
      sampleRate: 22_050,
      channels: 1,
      tags: {},
      chapters: [],
      attachedPicStream: null,
    },
  });
  const seed = async () => {
    e = await makeDriveMediaEnv({ probeFile: OK_PROBE as never });
    const root = e.fake.addFolder("Audio");
    const a = e.fake.addFolder("Author A", { parents: [root.id] });
    const b1 = e.fake.addFolder("Book One", { parents: [a.id] });
    e.fake.addFile("01.mp3", "x".repeat(100), { parents: [b1.id] });
    const u = await e.user("alice");
    const lib = await e.library(u, root);
    await e.scans.idle();
    return { root, a, lib };
  };

  it("a folder moved into the library from elsewhere brings its existing contents", async () => {
    const { root, a, lib } = await seed();
    const elsewhere = e.fake.addFolder("Album X");
    const disc = e.fake.addFolder("Disc 1", { parents: [elsewhere.id] });
    e.fake.addFile("a.mp3", "a".repeat(50), { parents: [elsewhere.id] });
    e.fake.addFile("b.mp3", "b".repeat(60), { parents: [disc.id] });
    await e.runtime.pollOnce(e.runtime.libraryRow(lib.id) as never, e.scans);
    await e.scans.idle();
    expect([...e.runtime.sync.tree(lib.id, root.id).files.keys()]).not.toContain(
      "Author A/Album X/a.mp3",
    );
    e.fake.move(elsewhere.id, a.id); // one change for the folder; its children are not reported
    await e.runtime.pollOnce(e.runtime.libraryRow(lib.id) as never, e.scans);
    await e.scans.idle();
    const files = [...e.runtime.sync.tree(lib.id, root.id).files.keys()];
    expect(files).toContain("Author A/Album X/a.mp3");
    expect(files).toContain("Author A/Album X/Disc 1/b.mp3");
    const live = e.opened.db
      .all<{ key: string }>(
        sql`SELECT key FROM files WHERE library_id = ${lib.id} AND missing_since IS NULL`,
      )
      .map((r) => r.key);
    expect(live).toContain(`drive/${lib.id}/Author A/Album X/Disc 1/b.mp3`);
  });

  it("runs of one library never overlap, whatever started them", async () => {
    const { root, lib } = await seed();
    let open = 0;
    let max = 0;
    const slow = async <T>(v: T): Promise<T> => {
      open++;
      max = Math.max(max, open);
      await new Promise((r) => setTimeout(r, 15));
      open--;
      return v;
    };
    const sync = createDriveSync({
      db: e.opened.db,
      api: {
        startPageToken: () => slow({ startPageToken: "t1" }),
        listFiles: () => slow({ files: [] }),
        changes: () => slow({ changes: [], newStartPageToken: "t2" }),
      } as never,
      maxFiles: 100,
      now: Date.now,
    });
    const credential = e.opened.db.all<{ c: string }>(
      sql`SELECT credential_id c FROM libraries WHERE id = ${lib.id}`,
    )[0]?.c as string;
    const t = { libraryId: lib.id, credentialId: credential, rootId: root.id, driveId: null };
    await Promise.all([sync.full(t), sync.incremental(t), sync.full(t), sync.incremental(t)]);
    expect(max).toBe(1);
    // A failing run does not wedge the queue.
    const bad = createDriveSync({
      db: e.opened.db,
      api: {
        startPageToken: async () => {
          throw new Error("boom");
        },
      } as never,
      maxFiles: 100,
      now: Date.now,
    });
    await expect(bad.full(t)).rejects.toThrow("boom");
    await expect(bad.full(t)).rejects.toThrow("boom");
  });
});

describe("changes poll (finding 15)", () => {
  let e: DriveMediaEnv;
  afterEach(async () => {
    await e?.cleanup();
  });

  it("stays quiet while the credential needs reconnecting, and resumes once it is connected", async () => {
    const warns: unknown[][] = [];
    const runtimeLogger = new Proxy(
      {},
      {
        get: (_t, k) => (k === "warn" ? (...a: unknown[]) => warns.push(a) : () => undefined),
      },
    ) as never;
    e = await makeDriveMediaEnv({
      runtimeLogger,
      probeFile: (async () => ({ ok: true, result: {} })) as never,
    });
    const root = e.fake.addFolder("Audio");
    e.fake.addFile("01.mp3", "x".repeat(10), { parents: [root.id] });
    const u = await e.user("alice");
    const lib = await e.library(u, root);
    await e.scans.idle();
    const row = () => e.runtime.libraryRow(lib.id) as never;
    const credential = e.opened.db.all<{ c: string }>(
      sql`SELECT credential_id c FROM libraries WHERE id = ${lib.id}`,
    )[0]?.c as string;

    e.drive.credentials.markNeedsReconnect(credential, "token_revoked");
    warns.length = 0;
    const before = e.fake.count("GET", /\/drive\/v3\/changes$/);
    for (let i = 0; i < 3; i++) await e.runtime.pollOnce(row(), e.scans);
    expect(warns).toEqual([]);
    expect(e.fake.count("GET", /\/drive\/v3\/changes$/)).toBe(before);

    // A different failure of a connected credential is still reported.
    e.drive.credentials.setStatus(credential, "connected", null);
    e.fake.faults.push({ match: /GET \/drive\/v3\/changes/, status: 500, body: {}, times: 20 });
    await e.runtime.pollOnce(row(), e.scans);
    expect(warns.length).toBe(1);
  });
});
