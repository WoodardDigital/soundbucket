import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Start another process that holds the lock at `path` (a real cross-process holder). */
export function holdLockInChild(path: string): Promise<ChildProcess> {
  const helper = fileURLToPath(new URL("./hold-lock.ts", import.meta.url));
  const c = spawn(process.execPath, ["--import", "tsx", helper, path], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((resolve, reject) => {
    c.once("error", reject);
    c.once("exit", (code) => reject(new Error(`lock holder exited early (${code})`)));
    c.stdout?.on("data", (d: Buffer) => {
      if (d.toString().includes("locked")) resolve(c);
    });
  });
}
