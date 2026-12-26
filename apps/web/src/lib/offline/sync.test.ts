import type { SyncRequest, SyncResponse } from "@soundbucket/api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { resetDbForTests } from "./idb";
import { queueProgress, queueSize } from "./progress-queue";
import {
  BACKOFF_MIN_MS,
  beaconFlush,
  KEEPALIVE_BODY_LIMIT,
  SyncManager,
  THROTTLE_MS,
} from "./sync";

const entry = (id: string, at = 1) => ({
  userId: "u1",
  itemId: id,
  body: { positionMs: 5, durationMs: 100, isFinished: false, clientUpdatedAt: at, deviceId: "d" },
});
const winning = (id: string) => ({
  targetType: "book" as const,
  targetId: id,
  positionMs: 5,
  durationMs: 100,
  isFinished: false,
  finishedAt: null,
  clientUpdatedAt: 1,
});

function make(send: (b: SyncRequest) => Promise<SyncResponse>, online = true) {
  let now = 1_000_000;
  const timers: { fn: () => void; ms: number }[] = [];
  const outcomes: unknown[] = [];
  const m = new SyncManager({
    send,
    userId: () => "u1",
    now: () => now,
    online: () => online,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => {},
    onOutcome: (o) => outcomes.push(o),
  });
  return {
    m,
    timers,
    outcomes,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
});

describe("SyncManager.flush", () => {
  it("empty queue does nothing", async () => {
    const send = vi.fn();
    expect(await make(send).m.flush()).toBe("empty");
    expect(send).not.toHaveBeenCalled();
  });

  it("applied=false is still a success: the entry leaves the queue and the winning row is returned", async () => {
    await queueProgress(entry("a"));
    const send = vi.fn(async () => ({
      progress: [
        {
          itemId: "a",
          targetType: "book" as const,
          applied: false,
          progress: winning("a"),
          error: null,
        },
      ],
      bookmarks: [],
      plays: [],
    }));
    const { m, outcomes } = make(send);
    expect(await m.flush()).toBe("synced");
    expect(await queueSize("u1")).toBe(0);
    expect(outcomes).toHaveLength(1);
  });

  it("not_found drops the entry", async () => {
    await queueProgress(entry("gone"));
    const { m } = make(async () => ({
      progress: [
        {
          itemId: "gone",
          targetType: "book",
          applied: false,
          progress: null,
          error: { code: "not_found" },
        },
      ],
      bookmarks: [],
      plays: [],
    }));
    await m.flush();
    expect(await queueSize("u1")).toBe(0);
  });

  it("a network failure keeps the queue and backs off", async () => {
    await queueProgress(entry("a"));
    const send = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ kind: "network" }))
      .mockResolvedValueOnce({ progress: [], bookmarks: [] });
    const { m, timers } = make(send);
    expect(await m.flush()).toBe("retry");
    expect(await queueSize("u1")).toBe(1);
    m.schedule();
    expect(timers[0]?.ms).toBeGreaterThanOrEqual(BACKOFF_MIN_MS);
  });

  it("5xx keeps entries too", async () => {
    await queueProgress(entry("a"));
    const { m } = make(async () => {
      throw new ApiError({ kind: "http", status: 503, code: "unavailable" });
    });
    expect(await m.flush()).toBe("retry");
    expect(await queueSize("u1")).toBe(1);
  });

  it("401 pauses the queue until resume() and keeps entries", async () => {
    await queueProgress(entry("a"));
    const send = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ kind: "http", status: 401, code: "unauthorized" }))
      .mockResolvedValue({
        progress: [
          { itemId: "a", targetType: "book", applied: true, progress: winning("a"), error: null },
        ],
        bookmarks: [],
      });
    const { m } = make(send);
    expect(await m.flush()).toBe("paused");
    expect(await m.flush()).toBe("paused");
    expect(send).toHaveBeenCalledTimes(1);
    expect(await queueSize("u1")).toBe(1);
    m.resume();
    expect(await m.flush()).toBe("synced");
    expect(await queueSize("u1")).toBe(0);
  });

  it("offline: no call", async () => {
    await queueProgress(entry("a"));
    const send = vi.fn();
    expect(await make(send, false).m.flush()).toBe("offline");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("SyncManager.schedule", () => {
  it("throttles to one call per 10 s (trailing edge)", async () => {
    await queueProgress(entry("a"));
    const send = vi.fn(async () => ({ progress: [], bookmarks: [], plays: [] }));
    const { m, timers, advance } = make(send);
    await m.flush();
    advance(2000);
    m.schedule();
    m.schedule(); // second call while a timer is pending adds nothing
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(THROTTLE_MS - 2000);
  });
});

describe("beaconFlush", () => {
  type Init = RequestInit & { headers: Record<string, string>; body: string };
  const sent = (send: ReturnType<typeof vi.fn>) => send.mock.calls[0] as unknown as [string, Init];

  it("POSTs the queue with a keepalive fetch that carries the CSRF header", () => {
    const send = vi.fn(() => true);
    const ok = beaconFlush({ progress: [entry("a")], bookmarks: [] }, send);
    expect(ok).toBe(true);
    const [url, init] = sent(send);
    expect(url).toBe("/api/sync");
    expect(init.method).toBe("POST");
    expect(init.keepalive).toBe(true);
    expect(init.credentials).toBe("same-origin");
    expect(init.headers).toEqual({
      "content-type": "application/json",
      "X-SoundBucket-Client": "web",
    });
    expect(JSON.parse(init.body).progress).toHaveLength(1);
    expect(beaconFlush({ progress: [], bookmarks: [] }, send)).toBe(false);
  });

  it("trims the body to fit the keepalive limit", () => {
    const send = vi.fn(() => true);
    const progress = Array.from({ length: 2000 }, (_, i) => entry(`item-${i}`));
    beaconFlush({ progress, bookmarks: [] }, send);
    const [, init] = sent(send);
    expect(new TextEncoder().encode(init.body).length).toBeLessThanOrEqual(KEEPALIVE_BODY_LIMIT);
    const n = JSON.parse(init.body).progress.length;
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(2000);
    // The first entries are the ones kept (the rest stay queued).
    expect(JSON.parse(init.body).progress[0].itemId).toBe("item-0");
  });

  it("the default sender uses fetch, never sendBeacon, and swallows failures", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("offline"));
    const beacon = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("navigator", { sendBeacon: beacon });
    expect(beaconFlush({ progress: [entry("a")], bookmarks: [] })).toBe(true);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(beacon).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
