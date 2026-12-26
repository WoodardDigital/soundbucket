import type { PlayPut, SyncRequest, SyncResponse } from "@soundbucket/api";
import { openDB } from "idb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { getDb, resetDbForTests } from "./idb";
import { queuePlay, queueProgress, queueSize, snapshotQueue } from "./progress-queue";
import { beaconFlush, KEEPALIVE_BODY_LIMIT, SyncManager } from "./sync";

const play = (id: string): PlayPut => ({
  clientId: id,
  trackId: "t1",
  contextType: "album",
  contextId: "alb",
  startedAt: 1_700_000_000_000,
  listenedMs: 40_000,
  deviceId: "dev",
});
const prog = (id: string) => ({
  itemId: id,
  body: { positionMs: 5, durationMs: 100, isFinished: false, clientUpdatedAt: 1, deviceId: "d" },
});
/** The entry as queued by user u1. */
const mine = <T>(e: T): T & { userId: string } => ({ ...e, userId: "u1" });
const resp = (plays: SyncResponse["plays"]): SyncResponse => ({
  progress: [],
  bookmarks: [],
  plays,
});

function make(send: (b: SyncRequest) => Promise<SyncResponse>) {
  return new SyncManager({
    send,
    userId: () => "u1",
    now: () => 1_000_000,
    online: () => true,
    setTimer: () => 1,
    clearTimer: () => {},
  });
}

beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
});

describe("play queue", () => {
  it("is part of the snapshot and the queue size; a replay overwrites itself", async () => {
    await queuePlay(mine(play("p1")));
    await queuePlay(mine(play("p1")));
    await queuePlay(mine(play("p2")));
    expect((await snapshotQueue("u1")).plays).toHaveLength(2);
    expect(await queueSize("u1")).toBe(2);
  });

  it("plays go out in the same POST /api/sync as progress", async () => {
    await queueProgress(mine(prog("a")));
    await queuePlay(mine(play("p1")));
    const send = vi.fn(async (b: SyncRequest) => ({
      progress: b.progress.map((p) => ({
        itemId: p.itemId,
        targetType: "book" as const,
        applied: true,
        progress: null,
        error: null,
      })),
      bookmarks: [],
      plays: b.plays.map((p) => ({ clientId: p.clientId, recorded: true, error: null })),
    }));
    expect(await make(send).flush()).toBe("synced");
    expect(send.mock.calls[0]?.[0].plays).toHaveLength(1);
    expect(send.mock.calls[0]?.[0].progress).toHaveLength(1);
    expect(await queueSize("u1")).toBe(0);
  });

  it("recorded true and recorded false both remove the entry", async () => {
    await queuePlay(mine(play("p1")));
    await queuePlay(mine(play("p2")));
    await make(async () =>
      resp([
        { clientId: "p1", recorded: true, error: null },
        { clientId: "p2", recorded: false, error: null },
      ]),
    ).flush();
    expect(await queueSize("u1")).toBe(0);
  });

  it("not_found and invalid_request drop the entry; other per-entry errors keep it", async () => {
    await queuePlay(mine(play("gone")));
    await queuePlay(mine(play("bad")));
    await queuePlay(mine(play("later")));
    await make(async () =>
      resp([
        { clientId: "gone", recorded: false, error: { code: "not_found" } },
        { clientId: "bad", recorded: false, error: { code: "invalid_request" } },
        { clientId: "later", recorded: false, error: { code: "internal" } },
      ]),
    ).flush();
    const left = (await snapshotQueue("u1")).plays?.map((p) => p.clientId);
    expect(left).toEqual(["later"]);
  });

  it("network errors and 5xx keep the entries", async () => {
    await queuePlay(mine(play("p1")));
    expect(
      await make(async () => {
        throw new ApiError({ kind: "network" });
      }).flush(),
    ).toBe("retry");
    expect(
      await make(async () => {
        throw new ApiError({ kind: "http", status: 503, code: "unavailable" });
      }).flush(),
    ).toBe("retry");
    expect(await queueSize("u1")).toBe(1);
  });

  it("401 pauses the queue and keeps the entries", async () => {
    await queuePlay(mine(play("p1")));
    const m = make(async () => {
      throw new ApiError({ kind: "http", status: 401, code: "unauthorized" });
    });
    expect(await m.flush()).toBe("paused");
    expect(m.paused).toBe(true);
    expect(await queueSize("u1")).toBe(1);
  });

  it("a queue of only plays is not 'empty'", async () => {
    await queuePlay(mine(play("p1")));
    const send = vi.fn(async () => resp([{ clientId: "p1", recorded: true, error: null }]));
    expect(await make(send).flush()).toBe("synced");
    expect(send).toHaveBeenCalledOnce();
  });
});

describe("pagehide keepalive body", () => {
  it("stays under the limit, progress first, then plays", () => {
    const send = vi.fn(() => true);
    const progress = Array.from({ length: 300 }, (_, i) => mine(prog(`item-${i}`)));
    const plays = Array.from({ length: 800 }, (_, i) => mine(play(`p-${i}`)));
    beaconFlush({ progress, bookmarks: [], plays }, send);
    const init = (send.mock.calls[0] as unknown as [string, { body: string }])[1];
    expect(new TextEncoder().encode(init.body).length).toBeLessThanOrEqual(KEEPALIVE_BODY_LIMIT);
    const body = JSON.parse(init.body);
    expect(body.progress).toHaveLength(300);
    expect(body.plays.length).toBeGreaterThan(0);
    expect(body.plays.length).toBeLessThan(800);
    expect(body.plays[0].clientId).toBe("p-0");
  });

  it("sends plays alone when that is all there is", () => {
    const send = vi.fn(() => true);
    expect(beaconFlush({ progress: [], bookmarks: [], plays: [mine(play("p1"))] }, send)).toBe(
      true,
    );
  });
});

describe("IndexedDB version 2 upgrade", () => {
  it("is additive: the v1 downloads store and its rows survive, new stores appear", async () => {
    await resetDbForTests();
    indexedDB.deleteDatabase("soundbucket");
    const v1 = await openDB("soundbucket", 1, {
      upgrade(db) {
        const dl = db.createObjectStore("downloads", { keyPath: ["userId", "itemId"] });
        dl.createIndex("byUser", "userId");
        db.createObjectStore("progressQueue", { keyPath: "itemId" });
        db.createObjectStore("bookmarkQueue", { keyPath: "id" });
        db.createObjectStore("meta", { keyPath: "key" });
      },
    });
    await v1.put("downloads", { userId: "u1", itemId: "b1", status: "complete" });
    await v1.put("progressQueue", prog("a"));
    v1.close();

    const db = await getDb();
    expect(db.version).toBe(4);
    expect([...db.objectStoreNames].sort()).toEqual(
      [
        "bookSpeed",
        "bookmarkQueue",
        "downloads",
        "episodeDownloads",
        "meta",
        "musicDownloads",
        "playQueue",
        "progressQueue",
      ].sort(),
    );
    expect(await db.get("downloads", ["u1", "b1"])).toMatchObject({ status: "complete" });
    expect(await db.count("progressQueue")).toBe(1);
    expect(db.transaction("musicDownloads").store.keyPath).toEqual(["userId", "kind", "targetId"]);
  });
});
