import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSilentLogger } from "../../src/lib/logger.js";
import { BACKOFF_MS, LidarrPoller } from "../../src/lidarr/poller.js";
import {
  ALBUM_A,
  ALBUM_B,
  type LidarrEnv,
  MBID_A,
  MBID_B,
  makeLidarrEnv,
} from "../helpers/lidarr-env.js";

let e: LidarrEnv;
beforeEach(async () => {
  e = await makeLidarrEnv();
});
afterEach(() => e.close());

const DAY = 86_400_000;
const rowOf = (mbid: string) =>
  e.opened.sqlite
    .prepare("SELECT * FROM music_requests WHERE mbid_release_group = ?")
    .get(mbid) as {
    id: string;
    status: string;
    item_id: string | null;
    lidarr_album_id: number | null;
    error: string | null;
  };

async function request(mbid: string, name = "mem") {
  const m = await e.member(name, "auto");
  const r = await e.api.post("/api/requests", { mbid }, { cookie: m.cookie });
  return { m, id: r.json().request.id as string };
}

describe("pollOnce", () => {
  it("does not call Lidarr when no request is sent or downloading", async () => {
    expect(await e.service().pollOnce()).toEqual({ ran: false, unavailable: false });
    const m = await e.member("mem", "approval");
    await e.api.post("/api/requests", { mbid: MBID_A }, { cookie: m.cookie }); // pending_approval
    expect(await e.service().pollOnce()).toEqual({ ran: false, unavailable: false });
    expect(e.fake.calls.filter((c) => c.path === "/queue")).toHaveLength(0);
  });

  it("queue entry: downloading with progress (in memory only)", async () => {
    const { m, id } = await request(MBID_A);
    const lid = e.fake.held.get(MBID_A)?.id as number;
    e.fake.queue.push({
      albumId: lid,
      status: "downloading",
      trackedDownloadState: "downloading",
      size: 1000,
      sizeleft: 250,
    });
    expect(await e.service().pollOnce()).toEqual({ ran: true, unavailable: false });
    expect(rowOf(MBID_A).status).toBe("downloading");
    const v = (await e.api.get(`/api/requests/${id}`, { cookie: m.cookie })).json().request;
    expect(v).toMatchObject({ status: "downloading", progress: 0.75 });
    // One queue call for the tick; no per-album calls for albums that are in the queue.
    expect(e.fake.calls.filter((c) => c.path === "/queue")).toHaveLength(1);
    expect(e.fake.calls.filter((c) => c.path === "/album" && c.method === "GET")).toHaveLength(1); // only the send-time check
  });

  it("no queue entry and files present: imported, then a scan; matching makes it available", async () => {
    await request(MBID_A);
    const held = e.fake.held.get(MBID_A);
    if (held) held.trackFileCount = 10;
    await e.service().pollOnce();
    expect(rowOf(MBID_A).status).toBe("imported");
    await e.scans.idle();
    expect(e.scans.list(e.lib.id, 1)[0]?.trigger).toBe("lidarr");
    e.seedInLibrary(ALBUM_A);
    e.scans.start(e.lib, { trigger: "manual" });
    await e.scans.idle();
    expect(rowOf(MBID_A).status).toBe("available");
    expect(rowOf(MBID_A).item_id).toBeTruthy();
  });

  it("history with a grab: downloading", async () => {
    await request(MBID_A);
    const lid = e.fake.held.get(MBID_A)?.id as number;
    e.fake.history.set(lid, [{ eventType: "grabbed", albumId: lid, date: "2026-01-01" }]);
    await e.service().pollOnce();
    expect(rowOf(MBID_A).status).toBe("downloading");
  });

  it("album gone from Lidarr or unmonitored: failed with a short message", async () => {
    await request(MBID_A, "one");
    await request(MBID_B, "two");
    e.fake.held.delete(MBID_A);
    const second = e.fake.held.get(MBID_B);
    if (second) second.monitored = false;
    await e.service().pollOnce();
    expect(rowOf(MBID_A)).toMatchObject({
      status: "failed",
      error: "The album is no longer in Lidarr",
    });
    expect(rowOf(MBID_B)).toMatchObject({
      status: "failed",
      error: "The album was unmonitored in Lidarr",
    });
    expect(e.fake.writes().every((w) => w.method !== "DELETE")).toBe(true);
  });

  it("stalled after SB_LIDARR_STALE_DAYS with no grab (fake clock); retry sends it again", async () => {
    const { id } = await request(MBID_A);
    e.clock.t += 13 * DAY;
    await e.service().pollOnce();
    expect(rowOf(MBID_A).status).toBe("sent");
    e.clock.t += 2 * DAY;
    await e.service().pollOnce();
    expect(rowOf(MBID_A).status).toBe("stalled");
    // Stalled requests are not polled any more, but stay monitored in Lidarr.
    expect(e.fake.held.get(MBID_A)?.monitored).toBe(true);
    const before = e.fake.calls.length;
    expect(await e.service().pollOnce()).toEqual({ ran: false, unavailable: false });
    expect(e.fake.calls).toHaveLength(before);
    const r = await e.api.post(`/api/requests/${id}/retry`, {}, { cookie: e.admin.cookie });
    expect(r.json().request.status).toBe("sent");
    expect(e.fake.calls.filter((c) => c.method === "POST" && c.path === "/album")).toHaveLength(1);
  });

  it("checks at most 20 albums a tick", async () => {
    const m = await e.member("bulk", "auto");
    e.cfg.maxOpen = 100;
    e.cfg.requestsPerDay = 100;
    for (let i = 0; i < 25; i++) {
      const mbid = `${(i + 100).toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`;
      e.fake.catalogue.push({ mbid, title: `Bulk ${i}`, artist: "B", year: 2000 });
      await e.api.post("/api/requests", { mbid }, { cookie: m.cookie });
    }
    e.fake.calls.length = 0;
    await e.service().pollOnce();
    expect(e.fake.calls.filter((c) => c.path === "/album")).toHaveLength(20);
  });

  it("an unreachable Lidarr is reported as unavailable and leaves rows alone", async () => {
    await request(MBID_A);
    e.fake.script("GET /queue", { kind: "status", code: 500 });
    const r = await e.service().pollOnce();
    expect(r.ran).toBe(true);
    expect(rowOf(MBID_A).status).toBe("sent");
  });
});

describe("matching", () => {
  async function imported(mbid = MBID_A) {
    await request(mbid);
    e.opened.sqlite.prepare("UPDATE music_requests SET status = 'imported'").run();
  }

  it("by release-group MBID", async () => {
    await imported();
    expect(e.service().matchAvailable()).toBe(0);
    expect(rowOf(MBID_A).status).toBe("imported"); // no match leaves it imported
    const s = e.seedInLibrary(ALBUM_A);
    expect(e.service().matchAvailable()).toBe(1);
    expect(rowOf(MBID_A)).toMatchObject({ status: "available", item_id: s.albumId });
  });

  it("weak fallback: case-folded artist and title when the album has no MBID tag", async () => {
    await imported();
    e.seedInLibrary({ ...ALBUM_A, title: "ALPHA RECORD", artist: "the alphas" }, false);
    expect(e.service().matchAvailable()).toBe(1);
    expect(rowOf(MBID_A).status).toBe("available");
  });

  it("a different album with the same title but another artist does not match", async () => {
    await imported();
    e.seedInLibrary({ ...ALBUM_A, artist: "Someone Else" }, false);
    expect(e.service().matchAvailable()).toBe(0);
  });

  it("a missing (deleted from the bucket) album does not match", async () => {
    await imported();
    const s = e.seedInLibrary(ALBUM_A);
    e.opened.sqlite.prepare("UPDATE items SET missing_since = 1 WHERE id = ?").run(s.albumId);
    expect(e.service().matchAvailable()).toBe(0);
  });

  it("runs after every successful scan of the library, whatever the trigger", async () => {
    await imported();
    e.seedInLibrary(ALBUM_A);
    e.scans.startScoped(e.lib, ["x/"], { trigger: "upload" });
    await e.scans.idle();
    expect(rowOf(MBID_A).status).toBe("available");
  });

  it("a deleted album nulls item_id on the request", async () => {
    await imported();
    const s = e.seedInLibrary(ALBUM_A);
    e.service().matchAvailable();
    expect(rowOf(MBID_A).item_id).toBe(s.albumId);
    e.opened.sqlite.prepare("DELETE FROM items WHERE id = ?").run(s.albumId);
    expect(rowOf(MBID_A).item_id).toBeNull();
    expect(rowOf(MBID_A).status).toBe("available");
  });

  it("other albums' requests are untouched", async () => {
    await imported(MBID_B);
    e.seedInLibrary(ALBUM_A);
    expect(e.service().matchAvailable()).toBe(0);
    expect(ALBUM_B.mbid).toBe(MBID_B);
  });
});

describe("LidarrPoller scheduling", () => {
  it("backs off to 10 minutes after 3 unreachable polls and recovers", async () => {
    let result = { ran: true, unavailable: true };
    const poller = new LidarrPoller({
      service: { pollOnce: async () => result },
      logger: createSilentLogger(),
      intervalMs: 120_000,
    });
    expect(poller.nextDelayMs()).toBe(120_000);
    await poller.tick();
    await poller.tick();
    expect(poller.nextDelayMs()).toBe(120_000);
    await poller.tick();
    expect(poller.consecutiveFailures).toBe(3);
    expect(poller.nextDelayMs()).toBe(BACKOFF_MS);
    result = { ran: true, unavailable: false };
    await poller.tick();
    expect(poller.nextDelayMs()).toBe(120_000);
    // An idle tick (nothing open) neither fails nor resets.
    result = { ran: false, unavailable: false };
    await poller.tick();
    expect(poller.consecutiveFailures).toBe(0);
  });

  it("real service: three polls against a dead Lidarr back off", async () => {
    await request(MBID_A);
    const poller = new LidarrPoller({
      service: e.service(),
      logger: createSilentLogger(),
      intervalMs: 1000,
    });
    await e.fake.stop();
    for (let i = 0; i < 3; i++) await poller.tick();
    expect(poller.nextDelayMs()).toBe(BACKOFF_MS);
  });

  it("starts and stops with injected timers, and never throws out of a tick", async () => {
    const timers: { fn: () => void; ms: number }[] = [];
    const poller = new LidarrPoller({
      service: {
        pollOnce: async () => {
          throw new Error("boom");
        },
      },
      logger: createSilentLogger(),
      intervalMs: 5000,
      setTimer: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearTimer: () => undefined,
    });
    poller.start();
    expect(timers.map((t) => t.ms)).toEqual([5000]);
    timers[0]?.fn();
    await new Promise((r) => setTimeout(r, 10));
    expect(timers).toHaveLength(2); // re-armed after the tick, despite the error
    await poller.stop();
    timers[1]?.fn();
    await new Promise((r) => setTimeout(r, 10));
    expect(timers).toHaveLength(2); // stopped: no further timers
  });
});
