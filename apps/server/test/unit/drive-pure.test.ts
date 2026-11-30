import { closeSync, fstatSync, mkdtempSync, openSync, readdirSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { BlockCache } from "../../src/drive/blockcache.js";
import { DriveLimiter } from "../../src/drive/limiter.js";
import { ProbeProxy, type ProbeSource } from "../../src/drive/probe-proxy.js";
import {
  childSegments,
  DriveTree,
  FOLDER_MIME,
  isIndexable,
  type NodeRow,
  scopesBetween,
  segmentOf,
} from "../../src/drive/tree.js";

const node = (
  id: string,
  parent: string | null,
  name: string,
  o: Partial<NodeRow> = {},
): NodeRow => ({
  fileId: id,
  parentId: parent,
  name,
  mime: name.includes(".") ? "audio/mpeg" : FOLDER_MIME,
  size: 10,
  md5: `md5-${id}`,
  modified: 1,
  created: 1,
  trashed: false,
  ...o,
});

describe("node cache keys", () => {
  it("applies name hygiene and indexes only audio and cover images", () => {
    expect(segmentOf("a/b")).toBe("a_b");
    expect(segmentOf("..")).toBe("_..");
    expect(segmentOf("  ")).toBe("_");
    expect(segmentOf("x\u0000y")).toBe("xy");
    expect(isIndexable({ mime: "audio/mpeg", name: "a.MP3" })).toBe(true);
    expect(isIndexable({ mime: "application/vnd.google-apps.shortcut", name: "a.mp3" })).toBe(
      false,
    );
    expect(isIndexable({ mime: "text/plain", name: "notes.txt" })).toBe(false);
  });

  it("suffixes duplicate names deterministically: oldest keeps the plain name", () => {
    const kids = [
      node("zzzzzz1", "r", "a.mp3", { created: 5 }),
      node("aaaaaa2", "r", "a.mp3", { created: 1 }),
      node("mmmmmm3", "r", "a.mp3", { created: 5 }),
    ];
    const segs = childSegments(kids);
    expect(segs.get("aaaaaa2")).toBe("a.mp3");
    expect(segs.get("mmmmmm3")).toBe("a [mmmmmm].mp3");
    expect(segs.get("zzzzzz1")).toBe("a [zzzzzz].mp3");
    expect([...childSegments([...kids].reverse()).entries()].sort()).toEqual(
      [...segs.entries()].sort(),
    );
  });

  it("builds paths for deep trees and ignores cycles, orphans, trash and the staging folder", () => {
    const rows = [
      node("f1", "root", "Artist"),
      node("f2", "f1", "Album"),
      node("t1", "f2", "01.mp3"),
      node("c1", "c2", "Cycle"),
      node("c2", "c1", "Loop"),
      node("o1", "missing", "orphan.mp3"),
      node("tr", "f2", "gone.mp3", { trashed: true }),
      node("st", "root", ".soundbucket-incoming"),
      node("st1", "st", "x.mp3"),
      node("n1", "f2", "notes.txt"),
    ];
    const t = new DriveTree("root", rows);
    expect([...t.files.keys()]).toEqual(["Artist/Album/01.mp3"]);
    expect(t.pathOf("t1")).toBe("Artist/Album/01.mp3");
    expect(t.subfolders("")).toEqual(["Artist/"]);
    expect(t.subfolders("Artist/")).toEqual(["Artist/Album/"]);
  });

  it("scopes a moved folder by its old and new paths, and asks for a full run for root files", () => {
    const before = new DriveTree("root", [
      node("a", "root", "A"),
      node("b", "a", "B"),
      node("x", "b", "1.mp3"),
    ]);
    const after = new DriveTree("root", [
      node("a", "root", "A"),
      node("c", "root", "C"),
      node("b", "c", "B"),
      node("x", "b", "1.mp3"),
    ]);
    expect(scopesBetween(before, after)).toEqual(["A/B/", "C/B/"]);
    expect(scopesBetween(before, before)).toEqual([]);
    const rootFile = new DriveTree("root", [node("a", "root", "A"), node("r", "root", "r.mp3")]);
    expect(scopesBetween(new DriveTree("root", [node("a", "root", "A")]), rootFile)).toBe("full");
  });
});

describe("block cache", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "sb-bc-"));
  const id = (index: number, file = "f1", md5 = "m1") => ({
    libraryId: "L",
    fileId: file,
    md5,
    index,
  });
  const read = async (s: Readable | null) => {
    const out: Buffer[] = [];
    for await (const c of s as Readable) out.push(c as Buffer);
    return Buffer.concat(out);
  };

  it("stores, reads a slice, and evicts least recently used within the cap", async () => {
    const c = new BlockCache({ dir: dir(), maxBytes: 30, blockBytes: 10 });
    for (const i of [0, 1, 2]) expect(await c.put(id(i), Buffer.alloc(10, i + 1))).toBe(true);
    expect((await read(c.open(id(0), 2, 4)))[0]).toBe(1);
    expect(await c.put(id(3), Buffer.alloc(10, 9))).toBe(true); // evicts block 1 (0 was just used)
    expect(c.has(id(1))).toBe(false);
    expect(c.has(id(0))).toBe(true);
    expect(c.bytes).toBeLessThanOrEqual(30);
  });

  it("holds the cap under concurrent fills and skips a block that cannot fit", async () => {
    const c = new BlockCache({ dir: dir(), maxBytes: 25, blockBytes: 10 });
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => c.put(id(i), Buffer.alloc(10, i))),
    );
    expect(results.filter(Boolean).length).toBeGreaterThan(0);
    expect(c.bytes).toBeLessThanOrEqual(25);
    expect(await c.put(id(99), Buffer.alloc(100))).toBe(false);
    expect(await c.put(id(0), Buffer.alloc(10))).toBe(false); // duplicate
  });

  it("keeps versions apart, writes atomically, purges, and rebuilds its size at startup", async () => {
    const d = dir();
    const c = new BlockCache({ dir: d, maxBytes: 1000, blockBytes: 10 });
    await c.put(id(0, "f1", "old"), Buffer.alloc(10, 1));
    expect(c.has(id(0, "f1", "new"))).toBe(false);
    await c.put(id(0, "f1", "new"), Buffer.alloc(10, 2));
    await c.put(id(0, "f2", "m"), Buffer.alloc(7, 3));
    const files = readdirSync(join(d, "L", "f1-new"));
    expect(files).toEqual(["0"]); // no temp file left behind
    expect(new BlockCache({ dir: d, maxBytes: 1000, blockBytes: 10 }).bytes).toBe(27);
    c.purgeFile("L", "f1");
    expect(c.has(id(0, "f1", "old"))).toBe(false);
    expect(c.has(id(0, "f2", "m"))).toBe(true);
    c.purgeLibrary("L");
    expect(c.bytes).toBe(0);
    expect(c.libraryDirExists("L")).toBe(false);
  });

  it("a read stream that errors closes its descriptor once, never a reused one", async () => {
    const d = dir();
    const c = new BlockCache({ dir: d, maxBytes: 1000, blockBytes: 10 });
    await c.put(id(0), Buffer.alloc(10, 1));
    const s = c.open(id(0), 0, 9);
    if (!s) throw new Error("expected a cached block");
    let other = -1;
    // By the time "error" fires the stream has already closed its descriptor, so the number is
    // free: take it, as any other open in the process could, before any other error listener runs.
    s.prependListener("error", () => {
      other = openSync(join(d, "x"), "w");
    });
    s.on("error", () => {});
    const closed = new Promise((r) => s.once("close", r));
    s.destroy(new Error("client went away"));
    await closed;
    expect(other).toBeGreaterThanOrEqual(0);
    expect(() => fstatSync(other)).not.toThrow();
    closeSync(other);
  });

  it("is a no-op when off", async () => {
    const c = new BlockCache({ dir: dir(), maxBytes: 0 });
    expect(c.enabled).toBe(false);
    expect(await c.put(id(0), Buffer.alloc(5))).toBe(false);
    expect(c.open(id(0), 0, 1)).toBeNull();
  });
});

describe("limiter", () => {
  it("releases once, counts per user, library and process", () => {
    const l = new DriveLimiter({ perUser: 2, perLibrary: 1, global: 2 });
    const a = l.acquire("u");
    expect(l.acquire("u")).toBeTruthy();
    expect(l.acquire("u")).toBeNull();
    a?.();
    a?.(); // idempotent
    expect(l.userOpen("u")).toBe(1);
    const x = l.upstream("L1");
    expect(l.upstream("L1")).toBeNull(); // per library
    const y = l.upstream("L2");
    expect(l.upstream("L3")).toBeNull(); // global
    x?.();
    y?.();
    expect(l.globalOpen).toBe(0);
  });
});

describe("probe proxy requests", () => {
  let proxy: ProbeProxy | null = null;
  afterEach(async () => {
    await proxy?.stop();
  });
  const data = Buffer.from("0123456789abcdef");
  const source: ProbeSource = {
    stat: (k) => (k === "lib/a.mp3" ? { size: data.length, etag: "x" } : null),
    read: async (_k, o) => {
      const body = Readable.from([data.subarray(o.start, o.end + 1)]);
      return { body, length: o.end - o.start + 1 };
    },
  };
  let t = 0;
  const call = (path: string, o: { method?: string; headers?: Record<string, string> } = {}) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const port = (proxy as ProbeProxy).boundPort;
      const req = request(
        { host: "127.0.0.1", port, path, method: o.method ?? "GET", headers: o.headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
  const start = async () => {
    proxy = new ProbeProxy({ sourceFor: () => source, now: () => t });
    await proxy.start();
    return proxy;
  };

  it("serves ranges for a live token and nothing else", async () => {
    const p = await start();
    const g = p.register("L", "lib/a.mp3");
    const path = new URL(g.url).pathname;
    expect(g.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/p\/[0-9a-f]{64}\/file\.mp3$/);
    expect((await call(path, { headers: { range: "bytes=2-5" } })).body).toBe("2345");
    expect((await call(path)).body).toBe(data.toString());
    expect((await call(path, { method: "POST" })).status).toBe(405);
    expect((await call(path, { headers: { "x-forwarded-for": "1.2.3.4" } })).status).toBe(400);
    expect((await call(path, { headers: { forwarded: "for=1.2.3.4" } })).status).toBe(400);
    expect((await call(path, { headers: { host: "evil.test" } })).status).toBe(400);
    expect((await call("/p/short/file.mp3")).status).toBe(404);
    expect((await call(`/p/${"0".repeat(64)}/file.mp3`)).status).toBe(404);
    expect((await call("/etc/passwd")).status).toBe(404);
    g.release();
    expect((await call(path)).status).toBe(404);
  });

  it("expires tokens, spends the request budget and revokes by library", async () => {
    const p = await start();
    const a = p.register("L", "lib/a.mp3");
    t += 16 * 60_000;
    expect((await call(new URL(a.url).pathname)).status).toBe(404);
    const b = p.register("L", "lib/a.mp3");
    p.revokeLibrary("L");
    expect((await call(new URL(b.url).pathname)).status).toBe(404);
    expect(p.activeTokens).toBe(0);
  });
});
