import type { SyncRequest, SyncResponse } from "@soundbucket/api";
import { openDB } from "idb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dbOpenError, getDb, resetDbForTests } from "./idb";
import {
  adoptLegacyQueue,
  listQueuedBookmarks,
  queueBookmark,
  queuePlay,
  queueProgress,
  queueSize,
  snapshotQueue,
  unmatchedQueueCount,
} from "./progress-queue";
import { SyncManager } from "./sync";

beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
});

const body = (at = 1) => ({
  positionMs: 5,
  durationMs: 100,
  isFinished: false,
  clientUpdatedAt: at,
  deviceId: "d",
});
const play = (userId: string, clientId: string) => ({
  userId,
  clientId,
  trackId: "t1",
  contextType: "album" as const,
  contextId: "alb",
  startedAt: 1_700_000_000_000,
  listenedMs: 40_000,
  deviceId: "dev",
});

describe("IndexedDB v3 to v4 (queue owners)", () => {
  it("keeps every queued entry and gives it to the user signed in at upgrade time", async () => {
    const v3 = await openDB("soundbucket", 3, {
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
        const ed = db.createObjectStore("episodeDownloads", { keyPath: ["userId", "episodeId"] });
        ed.createIndex("byUser", "userId");
      },
    });
    await v3.put("meta", { key: "lastUser", value: { id: "uA", username: "a" } });
    await v3.put("progressQueue", { itemId: "b1", body: body() });
    await v3.put("progressQueue", { itemId: "e1", targetType: "episode", body: body(2) });
    await v3.put("bookmarkQueue", {
      id: "bk1",
      op: "delete",
      clientUpdatedAt: 3,
      body: { clientUpdatedAt: 3 },
    });
    const { userId: _u, ...legacyPlay } = play("x", "p1");
    await v3.put("playQueue", legacyPlay);
    await v3.put("downloads", { userId: "uA", itemId: "b9", status: "complete" });
    v3.close();

    const db = await getDb();
    expect(db.version).toBe(4);
    const snapA = await snapshotQueue("uA");
    expect(snapA.progress.map((e) => e.itemId).sort()).toEqual(["b1", "e1"]);
    expect(snapA.progress.find((e) => e.itemId === "e1")?.targetType).toBe("episode");
    expect(snapA.bookmarks.map((e) => e.id)).toEqual(["bk1"]);
    expect(snapA.plays?.map((e) => e.clientId)).toEqual(["p1"]);
    expect(await snapshotQueue("uB")).toEqual({ progress: [], bookmarks: [], plays: [] });
    // other stores are untouched
    expect(await db.get("downloads", ["uA", "b9"])).toMatchObject({ status: "complete" });
    expect(db.transaction("progressQueue").store.keyPath).toEqual(["userId", "itemId"]);
  });

  it("with no known user, old entries are kept but sent for nobody", async () => {
    const v1 = await openDB("soundbucket", 1, {
      upgrade(db) {
        const dl = db.createObjectStore("downloads", { keyPath: ["userId", "itemId"] });
        dl.createIndex("byUser", "userId");
        db.createObjectStore("progressQueue", { keyPath: "itemId" });
        db.createObjectStore("bookmarkQueue", { keyPath: "id" });
        db.createObjectStore("meta", { keyPath: "key" });
      },
    });
    await v1.put("progressQueue", { itemId: "b1", body: body() });
    v1.close();
    const db = await getDb();
    expect(await db.count("progressQueue")).toBe(1);
    expect((await snapshotQueue("uA")).progress).toEqual([]);
    expect((await snapshotQueue(null)).progress).toEqual([]);
  });
});

/** A version 3 database with queued entries and (optionally) no last user. */
async function legacyDb(lastUser?: string) {
  const v3 = await openDB("soundbucket", 3, {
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
      const ed = db.createObjectStore("episodeDownloads", { keyPath: ["userId", "episodeId"] });
      ed.createIndex("byUser", "userId");
    },
  });
  if (lastUser) await v3.put("meta", { key: "lastUser", value: { id: lastUser } });
  await v3.put("progressQueue", { itemId: "b1", body: body() });
  const { userId: _u, ...legacyPlay } = play("x", "p1");
  await v3.put("playQueue", legacyPlay);
  v3.close();
}

describe("legacy entries with no known owner", () => {
  it("go to the one account that signs in after the upgrade", async () => {
    await legacyDb();
    await getDb();
    expect(await unmatchedQueueCount()).toBe(2);
    expect(await adoptLegacyQueue("uA")).toBe(2);
    expect(await unmatchedQueueCount()).toBe(0);
    expect((await snapshotQueue("uA")).progress.map((e) => e.itemId)).toEqual(["b1"]);
    expect((await snapshotQueue("uA")).plays?.map((e) => e.clientId)).toEqual(["p1"]);
    // signing in again changes nothing
    expect(await adoptLegacyQueue("uA")).toBe(0);
  });

  it("stay unsent, and are counted, once a second account has signed in", async () => {
    await legacyDb();
    await getDb();
    // two accounts sign in before the first one's adoption ran (or adoption ran for neither)
    const db = await getDb();
    await db.put("meta", { key: "queueAccounts", value: ["uA"] });
    expect(await adoptLegacyQueue("uB")).toBe(0);
    expect(await unmatchedQueueCount()).toBe(2);
    expect((await snapshotQueue("uA")).progress).toEqual([]);
    expect((await snapshotQueue("uB")).progress).toEqual([]);
    // and a later sign-in of the first account does not claim them either
    expect(await adoptLegacyQueue("uA")).toBe(0);
    expect(await unmatchedQueueCount()).toBe(2);
  });

  it("are not touched when the upgrade knew the last user", async () => {
    await legacyDb("uA");
    await getDb();
    expect(await unmatchedQueueCount()).toBe(0);
    expect(await adoptLegacyQueue("uB")).toBe(0);
    expect((await snapshotQueue("uB")).progress).toEqual([]);
    expect((await snapshotQueue("uA")).progress).toHaveLength(1);
  });
});

describe("a failing upgrade", () => {
  it("rolls back, does not stay broken, and succeeds on the next open", async () => {
    await legacyDb("uA");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
      throw new Error("boom");
    });
    await expect(getDb()).rejects.toBeTruthy();
    await new Promise((r) => setTimeout(r, 0));
    expect(dbOpenError).toBeTruthy();
    vi.restoreAllMocks();
    const db = await getDb(); // retried, not the cached rejection
    expect(db.version).toBe(4);
    expect(dbOpenError).toBeNull();
    expect((await snapshotQueue("uA")).progress.map((e) => e.itemId)).toEqual(["b1"]);
  });
});

describe("queued entries are sent only for their own account", () => {
  const settleAll = (b: SyncRequest): SyncResponse => ({
    progress: b.progress.map((p) => ({
      itemId: p.itemId,
      targetType: p.targetType ?? "book",
      applied: true,
      progress: null,
      error: null,
    })),
    bookmarks: b.bookmarks.map((x) => ({ id: x.id, applied: true, bookmark: null, error: null })),
    plays: b.plays.map((p) => ({ clientId: p.clientId, recorded: true, error: null })),
  });
  const manager = (user: () => string | null, send: (b: SyncRequest) => Promise<SyncResponse>) =>
    new SyncManager({
      send,
      userId: user,
      now: () => 1_000_000,
      online: () => true,
      setTimer: () => 1,
      clearTimer: () => {},
    });

  it("user B's sync never carries user A's progress, bookmarks or plays, and A's stay queued", async () => {
    // A listened offline, then signed out; B signs in on the same browser.
    await queueProgress({ userId: "uA", itemId: "shared-book", body: body(5) });
    await queueProgress({ userId: "uB", itemId: "shared-book", body: body(7) });
    await queueBookmark({
      userId: "uA",
      id: "bkA",
      op: "upsert",
      clientUpdatedAt: 1,
      body: { itemId: "shared-book", positionMs: 1, note: "", clientUpdatedAt: 1 },
    });
    await queuePlay(play("uA", "pA"));
    await queuePlay(play("uB", "pB"));
    const send = vi.fn(async (b: SyncRequest) => settleAll(b));
    expect(await manager(() => "uB", send).flush()).toBe("synced");
    const sent = send.mock.calls[0]?.[0] as SyncRequest;
    expect(sent.progress).toHaveLength(1);
    expect(sent.progress[0]?.clientUpdatedAt).toBe(7);
    expect(sent.bookmarks).toEqual([]);
    expect(sent.plays.map((p) => p.clientId)).toEqual(["pB"]);
    // the owner is not part of what goes to the server
    expect(sent.plays[0]).not.toHaveProperty("userId");
    expect(await queueSize("uB")).toBe(0);
    expect(await queueSize("uA")).toBe(3);
    expect((await listQueuedBookmarks("uA")).map((b) => b.id)).toEqual(["bkA"]);

    // A signs in again later: their entries go out then
    const sendA = vi.fn(async (b: SyncRequest) => settleAll(b));
    await manager(() => "uA", sendA).flush();
    expect(sendA.mock.calls[0]?.[0].progress[0]?.clientUpdatedAt).toBe(5);
    expect(await queueSize("uA")).toBe(0);
  });

  it("with nobody signed in nothing is sent", async () => {
    await queueProgress({ userId: "uA", itemId: "b1", body: body() });
    const send = vi.fn();
    expect(await manager(() => null, send).flush()).toBe("empty");
    expect(send).not.toHaveBeenCalled();
  });
});

afterEach(() => vi.restoreAllMocks());
