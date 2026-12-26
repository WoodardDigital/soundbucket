import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { installProcessErrorHandlers } from "../../src/app.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createMetrics } from "../../src/metrics.js";

const counted = async (m: ReturnType<typeof createMetrics>, kind: string) =>
  (await m.processErrors.get()).values.find((v) => v.labels.kind === kind)?.value ?? 0;

describe("process error handlers", () => {
  it("logs and counts an unhandled rejection and keeps running", async () => {
    const proc = new EventEmitter();
    const metrics = createMetrics({ version: "t", dbPath: "/nonexistent" });
    let stopped = 0;
    const exits: number[] = [];
    const off = installProcessErrorHandlers(proc, {
      logger: createSilentLogger(),
      metrics,
      stop: async () => {
        stopped++;
      },
      exit: (c) => exits.push(c),
    });
    proc.emit("unhandledRejection", new Error("boom"));
    proc.emit("unhandledRejection", "plain");
    expect(await counted(metrics, "rejection")).toBe(2);
    expect(stopped).toBe(0);
    expect(exits).toEqual([]);
    off();
    expect(proc.listenerCount("unhandledRejection")).toBe(0);
  });

  it("stops gracefully, bounded, then exits 1 on an uncaught exception", async () => {
    const proc = new EventEmitter();
    const metrics = createMetrics({ version: "t", dbPath: "/nonexistent" });
    const exits: number[] = [];
    let stops = 0;
    installProcessErrorHandlers(proc, {
      logger: createSilentLogger(),
      metrics,
      // A stop that never finishes: the cap must still exit.
      stop: () => {
        stops++;
        return new Promise<void>(() => undefined);
      },
      exit: (c) => exits.push(c),
      stopTimeoutMs: 20,
    });
    proc.emit("uncaughtException", new Error("bad"));
    proc.emit("uncaughtException", new Error("again"));
    await new Promise((r) => setTimeout(r, 60));
    expect(stops).toBe(1);
    expect(exits).toEqual([1]);
    expect(await counted(metrics, "exception")).toBe(2);
  });
});
