import { beforeEach, describe, expect, it, vi } from "vitest";
import { detail } from "../testing/fixtures";
import { bodyResponse, bytes, FakeDir } from "../testing/opfs-fake";
import {
  BG_BATCH_SIZE,
  type BgRegLike,
  batchCount,
  batchFiles,
  bgId,
  failureMessage,
  handleBgAbort,
  handleBgFail,
  handleBgSuccess,
  nextBatch,
  parseBgId,
} from "./bgfetch-sw";
import { type DownloadRecord, getDownload, putDownload, resetDbForTests } from "./idb";
import { setRootProvider } from "./opfs";

function rec(sizes: number[], over: Partial<DownloadRecord> = {}): DownloadRecord {
  const d = detail({ fileSizes: sizes });
  return {
    userId: "u1",
    itemId: "b1",
    status: "downloading",
    via: "bgfetch",
    files: d.files.map((f) => ({ fileId: f.id, size: f.size, bytesDone: 0, done: false })),
    detail: d,
    bytesTotal: sizes.reduce((a, b) => a + b, 0),
    addedAt: 1,
    ...over,
  };
}

function reg(
  id: string,
  parts: { fileId: string; data: Uint8Array }[],
  failureReason?: string,
): BgRegLike {
  return {
    id,
    failureReason,
    matchAll: async () =>
      parts.map((p) => ({
        request: { url: `https://x.test/api/items/b1/files/${p.fileId}/download?bg=1` },
        responseReady: Promise.resolve(bodyResponse(p.data, { status: 200 })),
      })),
  };
}

let root: FakeDir;
beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
  root = new FakeDir();
  setRootProvider(async () => root);
});

describe("ids and batching", () => {
  it("round-trips registration ids", () => {
    expect(parseBgId(bgId("u1", "b1", 2))).toEqual({ userId: "u1", itemId: "b1", batch: 2 });
    expect(parseBgId("dl:u1:b1")).toEqual({ userId: "u1", itemId: "b1", batch: 0 });
    expect(parseBgId("other")).toBeNull();
  });
  it("splits a book with more than 4 files into batches", () => {
    const files = Array.from({ length: 10 }, (_, i) => i);
    expect(BG_BATCH_SIZE).toBe(4);
    expect(batchCount(10)).toBe(3);
    expect(batchFiles(files, 0)).toEqual([0, 1, 2, 3]);
    expect(batchFiles(files, 2)).toEqual([8, 9]);
    const done = rec(Array(10).fill(10)).files.map((f, i) => ({ ...f, done: i < 4 }));
    expect(nextBatch(done)).toBe(1);
    expect(nextBatch(done.map((f) => ({ ...f, done: true })))).toBe(-1);
  });
  it("maps failure reasons", () => {
    expect(failureMessage("quota-exceeded")).toBe("Not enough space");
    expect(failureMessage("bad-status")).toBe("Server refused the download, sign in again");
    expect(failureMessage("fetch-error")).toBe("Download failed, tap to retry");
  });
});

describe("backgroundfetchsuccess", () => {
  it("writes files to OPFS, verifies sizes, completes the item and updates the UI", async () => {
    await putDownload(rec([1500, 2500]));
    const a = bytes(1500, 1);
    const b = bytes(2500, 2);
    const updateUI = vi.fn(async () => {});
    const prefetchCovers = vi.fn(async () => {});
    const waits: Promise<unknown>[] = [];
    await handleBgSuccess(
      {
        registration: reg("dl:u1:b1:0", [
          { fileId: "f0", data: a },
          { fileId: "f1", data: b },
        ]),
        waitUntil: (p) => void waits.push(p),
        updateUI,
      },
      { prefetchCovers },
    );
    const r = await getDownload("u1", "b1");
    expect(r?.status).toBe("complete");
    expect(r?.files.every((f) => f.done && f.bytesDone === f.size)).toBe(true);
    expect(root.read("books/b1/f0")).toEqual(a);
    expect(root.read("books/b1/f1")).toEqual(b);
    expect(root.list("books/b1")).toEqual(["f0", "f1"]);
    expect(updateUI).toHaveBeenCalledWith({ title: "Downloaded" });
    expect(prefetchCovers).toHaveBeenCalled();
  });

  it("a size mismatch marks the item error and leaves no file behind", async () => {
    await putDownload(rec([2000]));
    await handleBgSuccess({
      registration: reg("dl:u1:b1:0", [{ fileId: "f0", data: bytes(1999) }]),
      waitUntil: () => {},
    });
    const r = await getDownload("u1", "b1");
    expect(r?.status).toBe("error");
    expect(r?.files[0]?.done).toBe(false);
    expect(root.list("books/b1")).toEqual([]);
  });

  it("an OPFS failure (quota) marks the item error", async () => {
    root = new FakeDir({ left: 100 });
    setRootProvider(async () => root);
    await putDownload(rec([2000]));
    await handleBgSuccess({
      registration: reg("dl:u1:b1:0", [{ fileId: "f0", data: bytes(2000) }]),
      waitUntil: () => {},
    });
    expect((await getDownload("u1", "b1"))?.error).toBe("Not enough space");
  });

  it("with more batches left it starts the next one, else falls back to queued/foreground", async () => {
    const r = rec(Array(6).fill(500));
    await putDownload(r);
    const parts = r.files.slice(0, 4).map((f) => ({ fileId: f.fileId, data: bytes(500) }));
    const startNextBatch = vi.fn(async () => true);
    await handleBgSuccess(
      { registration: reg("dl:u1:b1:0", parts), waitUntil: () => {} },
      { startNextBatch },
    );
    expect(startNextBatch).toHaveBeenCalledWith(expect.anything(), 1);
    expect((await getDownload("u1", "b1"))?.status).toBe("downloading");

    await handleBgSuccess(
      { registration: reg("dl:u1:b1:0", []), waitUntil: () => {} },
      { startNextBatch: async () => false },
    );
    const after = await getDownload("u1", "b1");
    expect(after?.status).toBe("queued");
    expect(after?.via).toBe("foreground");
  });
});

describe("backgroundfetchfail and abort", () => {
  it("fail maps the reason and keeps completed files", async () => {
    const r = rec([100, 100]);
    r.files[0] = { fileId: "f0", size: 100, done: true, bytesDone: 100 };
    await putDownload(r);
    await handleBgFail({ registration: reg("dl:u1:b1:0", [], "bad-status"), waitUntil: () => {} });
    const after = await getDownload("u1", "b1");
    expect(after?.status).toBe("error");
    expect(after?.error).toBe("Server refused the download, sign in again");
    expect(after?.files[0]?.done).toBe(true);
  });

  it("abort sets paused with a Cancelled note", async () => {
    await putDownload(rec([100]));
    await handleBgAbort({ registration: reg("dl:u1:b1:0", []), waitUntil: () => {} });
    const after = await getDownload("u1", "b1");
    expect(after?.status).toBe("paused");
    expect(after?.note).toBe("Cancelled");
  });
});
