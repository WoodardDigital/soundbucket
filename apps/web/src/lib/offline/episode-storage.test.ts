import { openDB } from "idb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bodyResponse, bytes, FakeDir } from "../testing/opfs-fake";
import { episodeDetail } from "../testing/podcast-fixtures";
import {
  handleEpisodeBgAbort,
  handleEpisodeBgFail,
  handleEpisodeBgSuccess,
  isEpisodeReg,
} from "./episode-bgfetch-sw";
import {
  type EpisodeDownloadRecord,
  getDb,
  getEpisodeDownload,
  type ProgressQueueEntry,
  putEpisodeDownload,
  resetDbForTests,
} from "./idb";
import { setRootProvider } from "./opfs";
import {
  entryTargetType,
  getQueuedProgress,
  interpretSyncResponse,
  mergeProgress,
  queueProgress,
  toSyncRequest,
} from "./progress-queue";

beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
});

describe("IndexedDB v2 to v3", () => {
  it("adds episodeDownloads and leaves every existing store and row intact", async () => {
    const v2 = await openDB("soundbucket", 2, {
      upgrade(db) {
        const dl = db.createObjectStore("downloads", { keyPath: ["userId", "itemId"] });
        dl.createIndex("byUser", "userId");
        db.createObjectStore("progressQueue", { keyPath: "itemId" });
        db.createObjectStore("bookmarkQueue", { keyPath: "id" });
        db.createObjectStore("meta", { keyPath: "key" });
        const md = db.createObjectStore("musicDownloads", {
          keyPath: ["userId", "kind", "targetId"],
        });
        md.createIndex("byUser", "userId");
        db.createObjectStore("playQueue", { keyPath: "clientId" });
        db.createObjectStore("bookSpeed", { keyPath: "itemId" });
      },
    });
    await v2.put("downloads", { userId: "u1", itemId: "b1", status: "complete" });
    await v2.put("musicDownloads", {
      userId: "u1",
      kind: "album",
      targetId: "a1",
      status: "complete",
    });
    await v2.put("bookSpeed", { itemId: "b1", speed: 1.5 });
    await v2.put("progressQueue", { itemId: "old", body: { positionMs: 1 } });
    v2.close();

    const db = await getDb();
    expect(db.version).toBe(4);
    expect([...db.objectStoreNames]).toContain("episodeDownloads");
    expect(await db.get("downloads", ["u1", "b1"])).toMatchObject({ status: "complete" });
    expect(await db.get("musicDownloads", ["u1", "album", "a1"])).toMatchObject({
      status: "complete",
    });
    expect((await db.get("bookSpeed", "b1"))?.speed).toBe(1.5);
    expect(await db.count("progressQueue")).toBe(1);
    const store = db.transaction("episodeDownloads").store;
    expect(store.keyPath).toEqual(["userId", "episodeId"]);
    expect([...store.indexNames]).toEqual(["byUser"]);
  });
});

describe("ProgressQueueEntry.targetType", () => {
  const entry = (over: Partial<ProgressQueueEntry> = {}): ProgressQueueEntry => ({
    userId: "u1",
    itemId: "x1",
    body: { positionMs: 5, durationMs: 100, isFinished: false, clientUpdatedAt: 10, deviceId: "d" },
    ...over,
  });

  it("entries written before this phase have no targetType and are read as book", async () => {
    expect(entryTargetType(entry())).toBe("book");
    await queueProgress(entry()); // legacy shape
    expect(await getQueuedProgress("u1", "x1")).not.toHaveProperty("targetType");
    const req = toSyncRequest({
      progress: [(await getQueuedProgress("u1", "x1")) as ProgressQueueEntry],
      bookmarks: [],
    });
    expect(req.progress[0]?.targetType).toBe("book");
  });

  it("episode entries carry their type into POST /api/sync and survive coalescing", async () => {
    await queueProgress(entry({ itemId: "e1", targetType: "episode" }));
    await queueProgress(
      entry({
        itemId: "e1",
        targetType: "episode",
        body: {
          positionMs: 9,
          durationMs: 100,
          isFinished: false,
          clientUpdatedAt: 20,
          deviceId: "d",
          listenedMs: 4,
        },
      }),
    );
    const q = (await getQueuedProgress("u1", "e1")) as ProgressQueueEntry;
    expect(q.targetType).toBe("episode");
    expect(q.body.positionMs).toBe(9);
    expect(toSyncRequest({ progress: [q], bookmarks: [] }).progress[0]).toMatchObject({
      itemId: "e1",
      targetType: "episode",
    });
    expect(
      mergeProgress(entry({ targetType: "episode" }), entry({ targetType: "episode" })).targetType,
    ).toBe("episode");
  });

  it("results are matched by (targetType, itemId)", () => {
    const sent = {
      progress: [entry({ itemId: "e1", targetType: "episode" }), entry({ itemId: "b1" })],
      bookmarks: [],
    };
    const row = (id: string, targetType: "book" | "episode") => ({
      targetType,
      targetId: id,
      positionMs: 1,
      durationMs: 2,
      isFinished: false,
      finishedAt: null,
      clientUpdatedAt: 1,
    });
    const out = interpretSyncResponse(sent, {
      progress: [
        {
          itemId: "e1",
          targetType: "episode",
          applied: true,
          progress: row("e1", "episode"),
          error: null,
        },
        {
          itemId: "b1",
          targetType: "book",
          applied: true,
          progress: row("b1", "book"),
          error: null,
        },
        // an echo of the wrong type for a sent id is ignored
        {
          itemId: "e1",
          targetType: "book",
          applied: true,
          progress: null,
          error: { code: "not_found" },
        },
      ],
      bookmarks: [],
      plays: [],
    });
    expect(out.doneProgress.sort()).toEqual(["b1", "e1"]);
    expect(out.dropped).toEqual([]);
    expect(out.progressRows.map((r) => r.targetType).sort()).toEqual(["book", "episode"]);
  });
});

describe("service worker episode handlers", () => {
  const rec = (over: Partial<EpisodeDownloadRecord> = {}): EpisodeDownloadRecord => ({
    userId: "u1",
    episodeId: "e1",
    status: "downloading",
    via: "bgfetch",
    bgId: "dl:u1:ep:e1:0",
    file: { size: 3000, bytesDone: 0, done: false },
    snapshot: { episode: episodeDetail({ id: "e1" }), showTitle: "S", coverHash: null },
    bytesTotal: 3000,
    audioOnly: true,
    auto: false,
    addedAt: 1,
    ...over,
  });
  const ev = (id: string, body: Response | null, failureReason?: string) => {
    const updateUI = vi.fn(async () => {});
    return {
      updateUI,
      registration: {
        id,
        failureReason,
        matchAll: async () =>
          body
            ? [
                {
                  request: { url: "https://x/api/episodes/e1/fetch?bg=1" },
                  responseReady: Promise.resolve(body),
                },
              ]
            : [],
      },
      waitUntil() {},
    };
  };
  let root: FakeDir;
  beforeEach(() => {
    root = new FakeDir();
    setRootProvider(async () => root);
  });

  it("recognises episode registration ids only", () => {
    expect(isEpisodeReg("dl:u1:ep:e1:0")).toBe(true);
    expect(isEpisodeReg("dl:u1:b1:0")).toBe(false);
    expect(isEpisodeReg("dl:u1:album:a1:0")).toBe(false);
  });

  it("success: resolves the record in episodeDownloads, writes episodes/<id> and completes it", async () => {
    await putEpisodeDownload(rec());
    const prefetch = vi.fn(async () => {});
    const e = ev("dl:u1:ep:e1:0", bodyResponse(bytes(3000, 3), { status: 200 }));
    await handleEpisodeBgSuccess(e, { prefetchCovers: prefetch });
    expect(root.read("episodes/e1")).toEqual(bytes(3000, 3));
    expect(await getEpisodeDownload("u1", "e1")).toMatchObject({
      status: "complete",
      file: { done: true, size: 3000 },
    });
    expect(prefetch).toHaveBeenCalled();
    expect(e.updateUI).toHaveBeenCalledWith({ title: "Downloaded" });
  });

  it("a size mismatch is an error and leaves no file behind", async () => {
    await putEpisodeDownload(rec());
    await handleEpisodeBgSuccess(ev("dl:u1:ep:e1:0", bodyResponse(bytes(100), { status: 200 })));
    expect(await getEpisodeDownload("u1", "e1")).toMatchObject({ status: "error" });
    expect(root.read("episodes/e1")).toBeNull();
    expect(root.list("episodes")).toEqual([]);
  });

  it("an empty answer is an error", async () => {
    await putEpisodeDownload(rec());
    await handleEpisodeBgSuccess(ev("dl:u1:ep:e1:0", null));
    expect(await getEpisodeDownload("u1", "e1")).toMatchObject({ status: "error" });
  });

  it("ignores a registration whose record was removed", async () => {
    await handleEpisodeBgSuccess(ev("dl:u1:ep:gone:0", bodyResponse(bytes(10), {})));
    expect(await getEpisodeDownload("u1", "gone")).toBeUndefined();
  });

  it("fail and abort update the right store", async () => {
    await putEpisodeDownload(rec());
    await handleEpisodeBgFail(ev("dl:u1:ep:e1:0", null, "quota-exceeded"));
    expect(await getEpisodeDownload("u1", "e1")).toMatchObject({
      status: "error",
      error: "Not enough space",
    });
    await putEpisodeDownload(rec());
    await handleEpisodeBgAbort(ev("dl:u1:ep:e1:0", null));
    expect(await getEpisodeDownload("u1", "e1")).toMatchObject({
      status: "paused",
      note: "Cancelled",
    });
  });
});
