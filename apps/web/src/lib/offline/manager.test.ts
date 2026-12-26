import { beforeEach, describe, expect, it, vi } from "vitest";
import { detail } from "../testing/fixtures";
import { bodyResponse, bytes, FakeDir } from "../testing/opfs-fake";
import type { FgDeps } from "./foreground";
import { getDownload, listDownloads, putDownload, resetDbForTests } from "./idb";
import { type BgApiLike, DownloadManager, type ManagerDeps, pickPath } from "./manager";
import {
  fileSize,
  finalizePart,
  openPartWritable,
  partName,
  removePart,
  setRootProvider,
} from "./opfs";

let root: FakeDir;
beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
  root = new FakeDir();
  setRootProvider(async () => root);
});

const fg = (fetchImpl: typeof fetch): FgDeps => ({
  fetch: fetchImpl,
  partSize: async (i, f) => (await fileSize(i, partName(f))) ?? 0,
  openPart: async (i, f, a) => ({ writable: (await openPartWritable(i, f, a)).writable }),
  finalize: finalizePart,
  removePart,
  sleep: async () => {},
});

function bgApi(over: Partial<BgApiLike> = {}) {
  const calls: { id: string; urls: string[] }[] = [];
  const api: BgApiLike = {
    fetch: vi.fn(async (id: string, reqs: Request[]) => {
      calls.push({ id, urls: reqs.map((r: Request) => r.url) });
      return {
        id,
        downloaded: 0,
        downloadTotal: 0,
        abort: async () => true,
        addEventListener() {},
      };
    }),
    get: async () => undefined,
    ...over,
  };
  return { api, calls };
}

function make(
  opts: {
    bg?: BgApiLike | null;
    fetchImpl?: typeof fetch;
    est?: { usage: number; quota: number };
    conn?: { type?: string };
  } = {},
) {
  const deps: ManagerDeps = {
    fg: fg(opts.fetchImpl ?? (async () => new Response(null, { status: 500 }))),
    bgApi: async () => opts.bg ?? null,
    storageEstimate: async () => opts.est ?? { usage: 0, quota: 1e12 },
    persist: async () => true,
    persisted: async () => true,
    connection: () => opts.conn,
    removeItemFiles: async () => {},
    removeAllFiles: async () => {},
    prefetchCovers: async () => {},
    now: () => 1000,
    origin: "https://x.test",
  };
  return new DownloadManager(deps);
}

// The foreground download runs on its own: wait until book b1 is stored as complete (a fixed 30 ms
// was too short on a busy machine), up to 3 s, then let the manager's own state catch up.
const settle = async () => {
  for (let i = 0; i < 300; i++) {
    if ((await getDownload("u1", "b1"))?.status === "complete") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 10));
};

describe("path selection", () => {
  it("Background Fetch when available, foreground otherwise", () => {
    expect(pickPath(true)).toBe("bgfetch");
    expect(pickPath(false)).toBe("foreground");
  });

  it("registers one batch of at most 4 requests with ?bg=1 and the user-scoped id", async () => {
    const { api, calls } = bgApi();
    const m = make({ bg: api });
    await m.load("u1");
    await m.start(detail({ fileSizes: Array(6).fill(1000) }));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.id).toBe("dl:u1:b1:0");
    expect(calls[0]?.urls).toHaveLength(4);
    expect(calls[0]?.urls[0]).toBe("https://x.test/api/items/b1/files/f0/download?bg=1");
    expect((await getDownload("u1", "b1"))?.status).toBe("downloading");
  });

  it("falls back to the foreground downloader when Background Fetch refuses", async () => {
    const data = bytes(1200);
    const { api } = bgApi({ fetch: vi.fn(async () => Promise.reject(new TypeError("refused"))) });
    const m = make({
      bg: api,
      fetchImpl: (async () => bodyResponse(data, { status: 200 })) as typeof fetch,
    });
    await m.load("u1");
    await m.start(detail({ fileSizes: [1200] }));
    await settle();
    const r = await getDownload("u1", "b1");
    expect(r?.via).toBe("foreground");
    expect(r?.status).toBe("complete");
    expect(root.read("books/b1/f0")).toEqual(data);
  });

  it("uses the foreground path when Background Fetch is unsupported", async () => {
    const data = bytes(800);
    const m = make({
      fetchImpl: (async () => bodyResponse(data, { status: 200 })) as typeof fetch,
    });
    await m.load("u1");
    await m.start(detail({ fileSizes: [800] }));
    await settle();
    expect((await getDownload("u1", "b1"))?.via).toBe("foreground");
    expect(m.isDownloaded("b1")).toBe(true);
  });
});

describe("guards", () => {
  it("refuses a book that does not fit", async () => {
    const m = make({ est: { usage: 900, quota: 1000 } });
    await m.load("u1");
    await expect(m.start(detail({ fileSizes: [500] }))).rejects.toMatchObject({ kind: "quota" });
    expect(m.list()).toHaveLength(0);
  });

  it("Wi-Fi only on cellular waits instead of starting", async () => {
    const { api, calls } = bgApi();
    const m = make({ bg: api, conn: { type: "cellular" } });
    await m.load("u1");
    await m.start(detail());
    expect(calls).toHaveLength(0);
    expect(m.get("b1")?.status).toBe("queued");
    expect(m.get("b1")?.note).toBe("Waiting for Wi-Fi");
  });

  it("downloads are keyed per user", async () => {
    await putDownload({
      userId: "u1",
      itemId: "b1",
      status: "complete",
      via: "foreground",
      files: [],
      detail: detail(),
      bytesTotal: 5,
      addedAt: 1,
    });
    const m = make();
    await m.load("u2");
    expect(m.list()).toHaveLength(0);
    await m.load("u1");
    expect(m.list()).toHaveLength(1);
    expect(await listDownloads("u2")).toHaveLength(0);
  });
});

describe("reconcile", () => {
  it("picks up an item the worker completed while the app was closed", async () => {
    const rec = {
      userId: "u1",
      itemId: "b1",
      status: "complete" as const,
      via: "bgfetch" as const,
      files: [{ fileId: "f0", size: 10, bytesDone: 10, done: true }],
      detail: detail(),
      bytesTotal: 10,
      addedAt: 1,
    };
    await putDownload(rec);
    const m = make();
    await m.load("u1");
    expect(m.isDownloaded("b1")).toBe(true);
  });

  it("requeues a Background Fetch item whose registration is gone onto the foreground path", async () => {
    await putDownload({
      userId: "u1",
      itemId: "b1",
      status: "downloading",
      via: "bgfetch",
      bgId: "dl:u1:b1:0",
      files: [{ fileId: "f0", size: 600, bytesDone: 0, done: false }],
      detail: detail({ fileSizes: [600] }),
      bytesTotal: 600,
      addedAt: 1,
    });
    const data = bytes(600);
    const { api } = bgApi();
    const m = make({
      bg: api,
      fetchImpl: (async () => bodyResponse(data, { status: 200 })) as typeof fetch,
    });
    await m.load("u1");
    await settle();
    const r = await getDownload("u1", "b1");
    expect(r?.via).toBe("foreground");
    expect(r?.status).toBe("complete");
  });
});
