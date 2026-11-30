import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  likeIds: vi.fn(),
  likeTrack: vi.fn(),
  unlikeTrack: vi.fn(),
  bulkLike: vi.fn(),
}));
vi.mock("../api/client", async (orig) => ({
  ...(await orig<typeof import("../api/client")>()),
  api: { ...h },
}));

import { ApiError } from "../api/client";
import { session } from "../auth/session.svelte";
import { toast } from "../ui/toast.svelte";
import { LIKES_OFFLINE_HINT, likes } from "./likes.svelte";

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(async () => {
  for (const f of Object.values(h)) f.mockReset();
  likes.clear();
  toast.items = [];
  session.me = { id: "u1" } as never;
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  h.likeIds.mockResolvedValue({ ids: ["a", "b"], updatedAt: 1 });
  h.likeTrack.mockResolvedValue({ liked: true, likedAt: 2 });
  h.unlikeTrack.mockResolvedValue({ liked: false });
});

describe("loading", () => {
  it("loads the id set once, on first use", async () => {
    expect(likes.has("a")).toBe(false); // starts the load
    await flush();
    expect(likes.has("a")).toBe(true);
    expect(likes.has("z")).toBe(false);
    expect(likes.count).toBe(2);
    expect(likes.has("b")).toBe(true);
    await likes.ensureLoaded();
    expect(h.likeIds).toHaveBeenCalledTimes(1);
  });

  it("refresh re-reads the set only once it has been loaded", async () => {
    await likes.refresh();
    expect(h.likeIds).not.toHaveBeenCalled();
    await likes.ensureLoaded();
    h.likeIds.mockResolvedValue({ ids: ["c"], updatedAt: 5 });
    await likes.refresh();
    expect(likes.has("c")).toBe(true);
    expect(likes.has("a")).toBe(false);
    expect(likes.count).toBe(1);
  });

  it("does not load while offline", async () => {
    session.onlineFlag = false;
    expect(likes.has("a")).toBe(false);
    await flush();
    expect(h.likeIds).not.toHaveBeenCalled();
    expect(likes.canEdit).toBe(false);
  });
});

describe("toggle", () => {
  it("flips at once and keeps the change when the server agrees", async () => {
    await likes.ensureLoaded();
    let release: () => void = () => {};
    h.likeTrack.mockImplementation(() => new Promise((r) => (release = () => r({ liked: true }))));
    const p = likes.toggle("n1");
    await flush();
    expect(likes.has("n1")).toBe(true); // optimistic, before the answer
    release();
    expect(await p).toBe(true);
    expect(h.likeTrack).toHaveBeenCalledWith("n1");
    expect(likes.count).toBe(3);
  });

  it("an already liked track is unliked with DELETE", async () => {
    await likes.ensureLoaded();
    expect(await likes.toggle("a")).toBe(false);
    expect(h.unlikeTrack).toHaveBeenCalledWith("a");
    expect(likes.has("a")).toBe(false);
  });

  it("rolls back and shows a toast when the call fails", async () => {
    await likes.ensureLoaded();
    h.likeTrack.mockRejectedValue(new ApiError({ kind: "http", status: 409, code: "likes_full" }));
    expect(await likes.toggle("n1")).toBe(false);
    expect(likes.has("n1")).toBe(false);
    expect(likes.count).toBe(2);
    expect(toast.items).toHaveLength(1);
    h.unlikeTrack.mockRejectedValue(new ApiError({ kind: "network" }));
    expect(await likes.toggle("a")).toBe(true);
    expect(likes.has("a")).toBe(true);
    expect(toast.items).toHaveLength(2);
  });

  it("does nothing offline except show the hint", async () => {
    await likes.ensureLoaded();
    session.onlineFlag = false;
    expect(await likes.toggle("n1")).toBe(false);
    expect(h.likeTrack).not.toHaveBeenCalled();
    expect(likes.has("n1")).toBe(false);
    expect(toast.items.map((t) => t.text)).toEqual([LIKES_OFFLINE_HINT]);
  });

  it("ignores a second tap on the same track while the first is in flight", async () => {
    await likes.ensureLoaded();
    let release: () => void = () => {};
    h.likeTrack.mockImplementation(() => new Promise((r) => (release = () => r({ liked: true }))));
    const first = likes.toggle("n1");
    await flush();
    await likes.toggle("n1");
    release();
    await first;
    expect(h.likeTrack).toHaveBeenCalledTimes(1);
    expect(likes.has("n1")).toBe(true);
  });
});

describe("setMany", () => {
  it("likes many through the bulk call and updates the set", async () => {
    await likes.ensureLoaded();
    h.bulkLike.mockResolvedValue({ changed: 2, skipped: 0, updatedAt: 9 });
    expect(await likes.setMany(["x", "y", "x"], true)).toEqual({ changed: 2, skipped: 0 });
    expect(h.bulkLike).toHaveBeenCalledWith(["x", "y"], true);
    expect(likes.has("x") && likes.has("y")).toBe(true);
    h.bulkLike.mockResolvedValue({ changed: 1, skipped: 0, updatedAt: 10 });
    await likes.setMany(["a"], false);
    expect(likes.has("a")).toBe(false);
  });

  it("re-reads the set when the server skipped tracks", async () => {
    await likes.ensureLoaded();
    h.bulkLike.mockResolvedValue({ changed: 1, skipped: 1, updatedAt: 9 });
    h.likeIds.mockResolvedValue({ ids: ["a", "b", "x"], updatedAt: 9 });
    expect(await likes.setMany(["x", "gone"], true)).toEqual({ changed: 1, skipped: 1 });
    expect(likes.has("x")).toBe(true);
    expect(likes.has("gone")).toBe(false);
  });

  it("sends more than 500 ids in chunks", async () => {
    await likes.ensureLoaded();
    h.bulkLike.mockResolvedValue({ changed: 1, skipped: 0, updatedAt: 9 });
    const many = Array.from({ length: 501 }, (_, i) => `t${i}`);
    expect(await likes.setMany(many, true)).toEqual({ changed: 2, skipped: 0 });
    expect(h.bulkLike).toHaveBeenCalledTimes(2);
  });

  it("returns null with a toast on failure, and refuses offline", async () => {
    await likes.ensureLoaded();
    h.bulkLike.mockRejectedValue(new ApiError({ kind: "network" }));
    expect(await likes.setMany(["x"], true)).toBeNull();
    expect(likes.has("x")).toBe(false);
    expect(toast.items).toHaveLength(1);
    session.onlineFlag = false;
    h.bulkLike.mockClear();
    expect(await likes.setMany(["x"], true)).toBeNull();
    expect(h.bulkLike).not.toHaveBeenCalled();
    expect(toast.items.at(-1)?.text).toBe(LIKES_OFFLINE_HINT);
  });
});
