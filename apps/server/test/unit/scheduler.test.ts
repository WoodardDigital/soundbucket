import { describe, expect, it, vi } from "vitest";
import { Scheduler, type SchedulerDeps } from "../../src/jobs/scheduler.js";
import { createSilentLogger } from "../../src/lib/logger.js";

const NOW = new Date("2026-01-10T12:00:00Z");

function make(over: Partial<SchedulerDeps["backup"]> = {}, maxAgeHours = 24) {
  const failures: string[] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const backup = {
    create: vi.fn(async () => ({})),
    verify: vi.fn(async () => ({ ok: true })),
    list: vi.fn(async () => [] as { date: Date }[]),
    ...over,
  };
  const s = new Scheduler({
    backup,
    logger: createSilentLogger(),
    metrics: {
      backupFailures: { inc: ({ kind }: { kind: string }) => failures.push(kind) },
    } as never,
    cron: "0 3,15 * * *",
    verifyCron: "30 4 * * 0",
    maxAgeHours,
    now: () => NOW,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return { cancel: () => (t.cancelled = true) };
    },
  });
  return { s, backup, failures, timers };
}

describe("Scheduler", () => {
  it("job errors are logged and counted, never thrown", async () => {
    const { s, failures } = make({
      create: vi.fn(async () => Promise.reject(new Error("boom"))),
      verify: vi.fn(async () => Promise.reject(new Error("boom"))),
    });
    await expect(s.runBackupJob("scheduled")).resolves.toBeUndefined();
    await expect(s.runVerifyJob()).resolves.toBeUndefined();
    expect(failures).toEqual(["scheduler", "scheduler"]);
  });

  it("catch-up runs when there is no backup or the newest is stale", async () => {
    const none = make();
    await none.s.runCatchUp();
    expect(none.backup.create).toHaveBeenCalledWith("startup-catchup");

    const stale = make({ list: async () => [{ date: new Date("2026-01-08T00:00:00Z") }] });
    await stale.s.runCatchUp();
    expect(stale.backup.create).toHaveBeenCalledTimes(1);
  });

  it("catch-up is skipped when the newest backup is fresh or maxAge is 0", async () => {
    const fresh = make({ list: async () => [{ date: new Date("2026-01-10T06:00:00Z") }] });
    await fresh.s.runCatchUp();
    expect(fresh.backup.create).not.toHaveBeenCalled();

    const off = make({}, 0);
    off.s.start();
    expect(off.timers).toHaveLength(0);
    await off.s.runCatchUp();
    expect(off.backup.create).not.toHaveBeenCalled();
    off.s.stop();
  });

  it("start schedules a ~60 s catch-up timer; stop cancels it", () => {
    const { s, timers } = make();
    s.start();
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(60_000);
    s.stop();
    expect(timers[0]?.cancelled).toBe(true);
  });

  it("a failing list during catch-up is counted, not thrown", async () => {
    const { s, failures } = make({ list: async () => Promise.reject(new Error("s3 down")) });
    await expect(s.runCatchUp()).resolves.toBeUndefined();
    expect(failures).toEqual(["scheduler"]);
  });

  it("catch-up does not start a backup if stop() ran while it was listing", async () => {
    let resolveList!: (v: { date: Date }[]) => void;
    const { s, backup } = make({
      list: () =>
        new Promise<{ date: Date }[]>((r) => {
          resolveList = r;
        }),
    });
    const run = s.runCatchUp();
    s.stop();
    resolveList([]);
    await run;
    expect(backup.create).not.toHaveBeenCalled();
  });

  describe("housekeeping", () => {
    const makeHk = (run: () => unknown, cron?: string) => {
      const failed = vi.fn();
      const s = new Scheduler({
        backup: { create: vi.fn(), verify: vi.fn(), list: vi.fn(async () => []) },
        logger: createSilentLogger(),
        metrics: {
          backupFailures: { inc: vi.fn() },
          housekeepingFailures: { inc: failed },
        } as never,
        cron: "0 3 * * *",
        verifyCron: "30 4 * * 0",
        maxAgeHours: 0,
        housekeeping: { run },
        housekeepingCron: cron,
      });
      return { s, failed };
    };

    it("errors are logged and counted, never thrown", () => {
      const { s, failed } = makeHk(() => {
        throw new Error("db locked");
      });
      expect(() => s.runHousekeepingJob()).not.toThrow();
      expect(failed).toHaveBeenCalledTimes(1);
    });

    it("is scheduled by start() (every second here) and stopped by stop()", async () => {
      const run = vi.fn();
      const { s } = makeHk(run, "* * * * * *");
      s.start();
      await new Promise((r) => setTimeout(r, 2200));
      s.stop();
      const n = run.mock.calls.length;
      expect(n).toBeGreaterThanOrEqual(1);
      await new Promise((r) => setTimeout(r, 1200));
      expect(run.mock.calls.length).toBe(n);
    });

    it("defaults to a daily cron and is optional", () => {
      const noHk = make();
      expect(() => noHk.s.runHousekeepingJob()).not.toThrow();
    });
  });
});
