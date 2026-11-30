import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, LockHeldError, lockHolder, lockPath } from "../../src/lib/lock.js";
import { holdLockInChild } from "../helpers/lock-child.js";

let dir: string;
let child: ChildProcess | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-lock-"));
});
afterEach(() => {
  child?.kill("SIGKILL");
  child = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const exited = (c: ChildProcess) => new Promise((r) => c.once("exit", r));

describe("lock", () => {
  it("acquires, reports the holder, releases", () => {
    const p = lockPath(dir);
    expect(lockHolder(p)).toBeNull();
    const lock = acquireLock(p);
    expect(lockHolder(p)).toBe(process.pid);
    expect(() => acquireLock(p)).toThrow(LockHeldError);
    lock.release();
    lock.release(); // idempotent
    expect(lockHolder(p)).toBeNull();
    acquireLock(p).release();
  });

  it("is exclusive across processes and freed when the holder is SIGKILLed", async () => {
    const p = lockPath(dir);
    child = await holdLockInChild(p);
    expect(lockHolder(p)).toBe(child.pid);
    expect(() => acquireLock(p)).toThrow(LockHeldError);
    const gone = exited(child);
    child.kill("SIGKILL");
    await gone;
    child = undefined;
    // no stale lock: the kernel released it with the process
    expect(lockHolder(p)).toBeNull();
    acquireLock(p).release();
  }, 20_000);

  it("a leftover pid file naming a live, unrelated process does not block (pid reuse)", () => {
    // What an older version left behind after a crash, where the pid now belongs to someone else.
    // In containers this is the normal case: pids (and thread ids) are small and get reused.
    const p = lockPath(dir);
    writeFileSync(p, `${process.ppid}\n`);
    expect(lockHolder(p)).toBeNull();
    const lock = acquireLock(p);
    expect(lockHolder(p)).toBe(process.pid);
    lock.release();
  });
});
