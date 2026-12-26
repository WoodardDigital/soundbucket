import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { checkDatabaseFile, type DatabaseCheck } from "../db/check.js";

/**
 * checkDatabaseFile in a worker thread, so a big database does not stall the event loop.
 * The full integrity_check stays: it is the check that makes a backup trustworthy.
 * Falls back to the synchronous check if no worker can be started.
 */
export function checkDatabaseFileAsync(path: string): Promise<DatabaseCheck> {
  const compiled = new URL("./check-worker.js", import.meta.url);
  const source = existsSync(compiled) ? compiled : new URL("./check-worker.ts", import.meta.url);
  return new Promise((resolve) => {
    let settled = false;
    const done = (res: DatabaseCheck) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    let worker: Worker;
    try {
      worker = new Worker(source, {
        workerData: { path },
        // Source runs (tsx, vitest) need the loader in the worker too.
        execArgv: source === compiled ? [] : ["--import", "tsx"],
      });
    } catch {
      done(checkDatabaseFile(path));
      return;
    }
    worker.once("message", (res: DatabaseCheck) => done(res));
    worker.once("error", (err) =>
      done({
        ok: false,
        problems: [`check worker failed: ${err.message}`],
        tableCounts: {},
        migrationCount: 0,
      }),
    );
    worker.once("exit", (code) =>
      done({
        ok: false,
        problems: [`check worker exited with code ${code}`],
        tableCounts: {},
        migrationCount: 0,
      }),
    );
  });
}
