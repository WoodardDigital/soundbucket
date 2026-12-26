import type { SyncResponse } from "@soundbucket/api";
import { beforeEach, describe, expect, it } from "vitest";
import type { ProgressQueueEntry } from "./idb";
import { getDb, resetDbForTests } from "./idb";
import {
  interpretSyncResponse,
  lww,
  mergeBookmark,
  mergeProgress,
  queueBookmark,
  queueProgress,
  removeSettled,
  snapshotQueue,
  toSyncRequest,
} from "./progress-queue";

const p = (itemId: string, at: number, pos = 1000, listened?: number): ProgressQueueEntry => ({
  userId: "u1",
  itemId,
  body: {
    positionMs: pos,
    durationMs: 100_000,
    isFinished: false,
    clientUpdatedAt: at,
    deviceId: "d",
    ...(listened ? { listenedMs: listened } : {}),
  },
});

beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
});

describe("mergeProgress", () => {
  it("keeps the newer write and sums unsent listenedMs", () => {
    const merged = mergeProgress(p("a", 100, 1000, 5000), p("a", 200, 2000, 7000));
    expect(merged.body.positionMs).toBe(2000);
    expect(merged.body.listenedMs).toBe(12_000);
  });
  it("an older incoming write does not win the position", () => {
    const merged = mergeProgress(p("a", 200, 2000, 1000), p("a", 100, 500, 1000));
    expect(merged.body.positionMs).toBe(2000);
    expect(merged.body.listenedMs).toBe(2000);
  });
  it("caps listenedMs at 6 hours", () => {
    const merged = mergeProgress(p("a", 1, 0, 5 * 3600_000), p("a", 2, 0, 5 * 3600_000));
    expect(merged.body.listenedMs).toBe(6 * 3600_000);
  });
});

describe("mergeBookmark", () => {
  it("latest op per bookmark wins, ties go to the incoming entry", () => {
    const up = {
      userId: "u1",
      id: "b",
      op: "upsert" as const,
      clientUpdatedAt: 5,
      body: { itemId: "i", positionMs: 1, note: "", clientUpdatedAt: 5 },
    };
    const del = {
      userId: "u1",
      id: "b",
      op: "delete" as const,
      clientUpdatedAt: 5,
      body: { clientUpdatedAt: 5 },
    };
    expect(mergeBookmark(up, del).op).toBe("delete");
    expect(mergeBookmark(del, { ...up, clientUpdatedAt: 4 }).op).toBe("delete");
  });
});

describe("lww", () => {
  it("strictly greater timestamp wins, equal keeps the stored row", () => {
    const stored = { clientUpdatedAt: 10, v: "stored" };
    expect(lww(stored, { clientUpdatedAt: 10, v: "incoming" }).v).toBe("stored");
    expect(lww(stored, { clientUpdatedAt: 11, v: "incoming" }).v).toBe("incoming");
    expect(lww(stored, { clientUpdatedAt: 9, v: "incoming" }).v).toBe("stored");
    expect(lww(undefined, { clientUpdatedAt: 1, v: "x" }).v).toBe("x");
  });
});

describe("queue in IndexedDB", () => {
  it("coalesces to the latest write per item", async () => {
    await queueProgress(p("a", 1, 100, 1000));
    await queueProgress(p("a", 2, 200, 2000));
    await queueProgress(p("b", 3, 300));
    const snap = await snapshotQueue("u1");
    expect(snap.progress).toHaveLength(2);
    const a = snap.progress.find((e) => e.itemId === "a");
    expect(a?.body.positionMs).toBe(200);
    expect(a?.body.listenedMs).toBe(3000);
  });

  it("builds the sync body", async () => {
    await queueProgress(p("a", 1));
    await queueBookmark({
      userId: "u1",
      id: "bk",
      op: "upsert",
      clientUpdatedAt: 2,
      body: { itemId: "a", positionMs: 5, note: "n", clientUpdatedAt: 2 },
    });
    await queueBookmark({
      userId: "u1",
      id: "bd",
      op: "delete",
      clientUpdatedAt: 3,
      body: { clientUpdatedAt: 3 },
    });
    const req = toSyncRequest(await snapshotQueue("u1"));
    expect(req.progress[0]).toMatchObject({ itemId: "a", deviceId: "d" });
    expect(req.bookmarks).toContainEqual({ op: "delete", id: "bd", clientUpdatedAt: 3 });
    expect(req.bookmarks).toContainEqual(
      expect.objectContaining({ op: "upsert", id: "bk", note: "n" }),
    );
  });
});

describe("interpretSyncResponse", () => {
  const row = (id: string, at = 1) => ({
    targetType: "book" as const,
    targetId: id,
    positionMs: 1,
    durationMs: 2,
    isFinished: false,
    finishedAt: null,
    clientUpdatedAt: at,
  });
  const sent = {
    progress: [p("a", 1), p("b", 1), p("c", 1), p("d", 1)],
    bookmarks: [],
  };
  const res: SyncResponse = {
    plays: [],
    progress: [
      { itemId: "a", targetType: "book", applied: true, progress: row("a"), error: null },
      { itemId: "b", targetType: "book", applied: false, progress: row("b", 99), error: null },
      {
        itemId: "c",
        targetType: "book",
        applied: false,
        progress: null,
        error: { code: "not_found" },
      },
      {
        itemId: "d",
        targetType: "book",
        applied: false,
        progress: null,
        error: { code: "internal_error" },
      },
    ],
    bookmarks: [],
  };

  it("settles applied and applied=false rows, drops not_found, keeps transient errors", () => {
    const out = interpretSyncResponse(sent, res);
    expect(out.doneProgress.sort()).toEqual(["a", "b", "c"]);
    expect(out.progressRows.map((r) => r.targetId).sort()).toEqual(["a", "b"]);
    expect(out.dropped).toEqual(["progress:c:not_found"]);
  });

  it("removeSettled keeps an entry rewritten while the request was in flight", async () => {
    await queueProgress(p("a", 1));
    await queueProgress(p("b", 1));
    const snap = await snapshotQueue("u1");
    await queueProgress(p("a", 50, 9999)); // newer write during the flight
    await removeSettled(snap, {
      doneProgress: ["a", "b"],
      doneBookmarks: [],
      progressRows: [],
      bookmarkRows: [],
      dropped: [],
    });
    const left = (await (await getDb()).getAll("progressQueue")).map((e) => e.itemId);
    expect(left).toEqual(["a"]);
  });
});
