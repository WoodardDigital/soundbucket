import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMetrics } from "../../src/metrics.js";
import { listenedDelta, MAX_STEP_MS } from "../../src/usage/estimate.js";
import { RETENTION_DAYS, UsageService, utcDay } from "../../src/usage/service.js";
import { type AuthEnv, makeAuthEnv } from "../helpers/auth-env.js";

const DAY = 86_400_000;
// 2026-11-12T12:00:00Z
const NOW = Date.UTC(2026, 10, 12, 12);

let env: AuthEnv;
let t: number;
let usage: UsageService;
let counted: { source: string; n: number }[];
let alice: string;
let bob: string;

beforeEach(() => {
  env = makeAuthEnv();
  t = NOW;
  counted = [];
  usage = new UsageService({
    db: env.opened.db,
    now: () => t,
    onBytes: (source, n) => counted.push({ source, n }),
  });
  alice = env.svc.users.create({ username: "alice", passwordHash: "h" }).id;
  bob = env.svc.users.create({ username: "bob", passwordHash: "h" }).id;
});
afterEach(() => {
  usage.close();
  env.cleanup();
});

const rows = () =>
  env.opened.db.all<{ user_id: string; day: string; source: string; bytes: number }>(
    sql`SELECT user_id, day, source, bytes FROM usage_daily ORDER BY user_id, day, source`,
  );

describe("UsageService: accumulate and flush", () => {
  it("keeps increments in memory until flushed, then upserts additively", () => {
    usage.record(alice, "download", 100);
    usage.record(alice, "download", 50);
    usage.record(alice, "stream_proxied", 7);
    usage.record(bob, "download", 1);
    expect(rows()).toEqual([]);
    usage.flush();
    expect(rows()).toEqual(
      expect.arrayContaining([
        { user_id: alice, day: "2026-11-12", source: "download", bytes: 150 },
        { user_id: alice, day: "2026-11-12", source: "stream_proxied", bytes: 7 },
        { user_id: bob, day: "2026-11-12", source: "download", bytes: 1 },
      ]),
    );
    expect(rows()).toHaveLength(3);
    // The second flush adds to the stored row (bytes = bytes + ?), it does not replace it.
    usage.record(alice, "download", 25);
    usage.flush();
    expect(rows().find((r) => r.user_id === alice && r.source === "download")?.bytes).toBe(175);
    usage.flush(); // nothing pending: no-op
    expect(rows().find((r) => r.user_id === alice && r.source === "download")?.bytes).toBe(175);
  });

  it("books bytes under the UTC day at which they were counted", () => {
    t = Date.UTC(2026, 10, 12, 23, 59, 59);
    usage.record(alice, "download", 1);
    t = Date.UTC(2026, 10, 13, 0, 0, 1);
    usage.record(alice, "download", 2);
    usage.flush();
    expect(rows().map((r) => [r.day, r.bytes])).toEqual([
      ["2026-11-12", 1],
      ["2026-11-13", 2],
    ]);
    expect(utcDay(Date.UTC(2026, 0, 1))).toBe("2026-01-01");
  });

  it("ignores zero, negative and NaN increments, and feeds the metric hook", () => {
    usage.record(alice, "download", 0);
    usage.record(alice, "download", -5);
    usage.record(alice, "download", Number.NaN);
    usage.record(alice, "podcast_proxy", 12.9);
    expect(counted).toEqual([{ source: "podcast_proxy", n: 12 }]);
    usage.flush();
    expect(rows().map((r) => r.bytes)).toEqual([12]);
  });

  it("flush on close writes what is left and stops the timers", () => {
    usage.start();
    usage.record(alice, "stream_estimated", 9);
    usage.close();
    expect(rows().map((r) => r.bytes)).toEqual([9]);
  });

  it("drops increments of a deleted user instead of failing the batch", () => {
    usage.record(alice, "download", 5);
    usage.record("ghost-user", "download", 5);
    usage.flush();
    expect(rows().map((r) => [r.user_id, r.bytes])).toEqual([[alice, 5]]);
  });

  it("keeps increments for the next flush when the write fails", () => {
    usage.record(alice, "download", 5);
    env.opened.sqlite.exec("ALTER TABLE usage_daily RENAME TO usage_daily_x");
    usage.flush(); // fails: table is gone
    env.opened.sqlite.exec("ALTER TABLE usage_daily_x RENAME TO usage_daily");
    usage.record(alice, "download", 1);
    usage.flush();
    expect(rows().map((r) => r.bytes)).toEqual([6]);
  });

  it("deleting a user cascades to their usage", () => {
    usage.record(alice, "download", 5);
    usage.flush();
    env.opened.sqlite.prepare("DELETE FROM users WHERE id = ?").run(alice);
    expect(rows()).toEqual([]);
  });
});

describe("UsageService: prune", () => {
  it("deletes rows older than 400 days and keeps the rest", () => {
    const ins = (day: string) =>
      env.opened.sqlite
        .prepare(
          "INSERT INTO usage_daily (user_id, day, source, bytes) VALUES (?, ?, 'download', 1)",
        )
        .run(alice, day);
    ins(utcDay(NOW - (RETENTION_DAYS + 1) * DAY));
    ins(utcDay(NOW - (RETENTION_DAYS + 30) * DAY));
    ins(utcDay(NOW - RETENTION_DAYS * DAY));
    ins(utcDay(NOW));
    expect(usage.prune()).toBe(2);
    expect(rows().map((r) => r.day)).toEqual([utcDay(NOW - RETENTION_DAYS * DAY), utcDay(NOW)]);
  });
});

describe("UsageService: report", () => {
  it("sums windows, splits by source, zero-fills the chart and includes unflushed bytes", () => {
    const put = (u: string, daysAgo: number, source: string, bytes: number) =>
      env.opened.sqlite
        .prepare("INSERT INTO usage_daily (user_id, day, source, bytes) VALUES (?, ?, ?, ?)")
        .run(u, utcDay(NOW - daysAgo * DAY), source, bytes);
    put(alice, 0, "download", 10);
    put(alice, 6, "stream_proxied", 20);
    put(alice, 7, "podcast_proxy", 40); // outside 7 d, inside 30 d
    put(alice, 29, "stream_estimated", 80);
    put(alice, 30, "download", 160); // only all-time
    put(bob, 3, "download", 5);
    usage.record(bob, "download", 1000); // unflushed, today

    const r = usage.report();
    expect(r.generatedAt).toBe(NOW);
    expect(r.overall).toEqual({
      today: 1010,
      last7d: 10 + 20 + 5 + 1000,
      last30d: 10 + 20 + 40 + 80 + 5 + 1000,
      allTime: 10 + 20 + 40 + 80 + 160 + 5 + 1000,
      bySource: { stream_proxied: 20, download: 1015, podcast_proxy: 40, stream_estimated: 80 },
    });
    expect(r.daily).toHaveLength(30);
    expect(r.daily[0]?.day).toBe(utcDay(NOW - 29 * DAY));
    expect(r.daily[29]).toEqual({ day: utcDay(NOW), bytes: 1010 });
    expect(r.daily.find((d) => d.day === utcDay(NOW - 10 * DAY))?.bytes).toBe(0);
    expect(r.daily.reduce((n, d) => n + d.bytes, 0)).toBe(r.overall.last30d);
    // Most bytes in the last 30 days first; every account is listed.
    expect(r.users.map((u) => u.username)).toEqual(["bob", "alice"]);
    expect(r.users[1]).toMatchObject({ userId: alice, username: "alice", adminLabel: null });
    expect(r.users[1]?.allTime).toBe(10 + 20 + 40 + 80 + 160);
    expect(usage.report().users[0]?.today).toBe(1000);
  });

  it("lists accounts without usage with zeros and carries the admin label", () => {
    env.opened.sqlite.prepare("UPDATE users SET admin_label = 'Dad' WHERE id = ?").run(bob);
    const r = usage.report();
    expect(r.users).toHaveLength(2);
    expect(r.users.find((u) => u.userId === bob)).toMatchObject({
      adminLabel: "Dad",
      allTime: 0,
      bySource: { stream_proxied: 0, download: 0, podcast_proxy: 0, stream_estimated: 0 },
    });
  });
});

describe("UsageService.meter", () => {
  const target = (o: { writableLength?: number } = {}) => {
    let close: () => void = () => undefined;
    return {
      raw: {
        writableLength: o.writableLength ?? 0,
        once(_ev: "close", fn: () => void) {
          close = fn;
        },
      },
      close: () => close(),
    };
  };

  it("passes bytes through unchanged and records the total once, at close", async () => {
    const reply = target();
    const m = usage.meter(reply, alice, "download", (n) => counted.push({ source: "chunk", n }));
    const out: Buffer[] = [];
    const src = Readable.from([Buffer.from("abc"), Buffer.from("defgh")]);
    await pipeline(src, m, async (it) => {
      for await (const c of it) out.push(c as Buffer);
    });
    expect(Buffer.concat(out).toString()).toBe("abcdefgh");
    expect(counted.filter((c) => c.source === "chunk").map((c) => c.n)).toEqual([3, 5]);
    expect(counted.filter((c) => c.source === "download")).toEqual([]); // not before close
    reply.close();
    reply.close(); // a second close event changes nothing
    expect(counted.filter((c) => c.source === "download")).toEqual([{ source: "download", n: 8 }]);
  });

  it("does not count bytes still queued when the client aborted", async () => {
    const reply = target({ writableLength: 3 });
    const m = usage.meter(reply, alice, "stream_proxied");
    m.write(Buffer.alloc(10));
    m.write(Buffer.alloc(10));
    m.write(Buffer.alloc(10));
    // Read one 10-byte chunk out; 20 bytes sit in the counter and 3 more in the socket queue.
    expect(m.read(10)?.length).toBe(10);
    expect(m.readableLength).toBe(20);
    reply.close(); // the client went away before the body ended
    expect(counted.find((c) => c.source === "stream_proxied")?.n).toBe(30 - 20 - 3);
    m.destroy();
  });

  it("records nothing for an empty body", async () => {
    const reply = target();
    const m = usage.meter(reply, alice, "download");
    await pipeline(Readable.from([]), m, async (it) => {
      for await (const _ of it);
    });
    reply.close();
    expect(counted).toEqual([]);
  });
});

describe("Prometheus counter", () => {
  it("is sb_served_bytes_total with only a source label", async () => {
    const metrics = createMetrics({ version: "t", dbPath: "/nonexistent" });
    const u = new UsageService({
      db: env.opened.db,
      now: () => t,
      onBytes: (source, n) => metrics.servedBytes.inc({ source }, n),
    });
    u.record(alice, "podcast_proxy", 42);
    const text = await metrics.registry.metrics();
    expect(text).toMatch(/^sb_served_bytes_total\{source="podcast_proxy"\} 42$/m);
    expect(text).not.toContain(alice);
    expect(text).not.toContain("alice");
  });
});

describe("listenedDelta", () => {
  const p = (positionMs: number, clientUpdatedAt: number) => ({ positionMs, clientUpdatedAt });
  it("counts a forward step up to twice the wall-clock gap", () => {
    expect(listenedDelta(p(0, 0), p(30_000, 20_000))).toBe(30_000);
    expect(listenedDelta(p(0, 0), p(40_000, 20_000))).toBe(40_000); // exactly 2x
    expect(listenedDelta(p(0, 0), p(40_001, 20_000))).toBe(0);
  });
  it("ignores backward moves, no movement and non-increasing clocks", () => {
    expect(listenedDelta(p(5000, 0), p(1000, 20_000))).toBe(0);
    expect(listenedDelta(p(5000, 0), p(5000, 20_000))).toBe(0);
    expect(listenedDelta(p(0, 5000), p(1000, 5000))).toBe(0);
    expect(listenedDelta(p(0, 5000), p(1000, 4000))).toBe(0);
  });
  it("caps one step at 15 minutes however long the gap", () => {
    const hour = 3_600_000;
    expect(listenedDelta(p(0, 0), p(MAX_STEP_MS, hour))).toBe(MAX_STEP_MS);
    expect(listenedDelta(p(0, 0), p(MAX_STEP_MS + 1, hour))).toBe(0);
  });
});
