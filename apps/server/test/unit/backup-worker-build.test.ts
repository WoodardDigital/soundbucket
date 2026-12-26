import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// The Dockerfile copies dist/ as-is, so check-async.js must find check-worker.js beside it.
// Build into a folder under the package (so node_modules resolve like in the image) and run the
// built check from there.
describe("backup check worker in built output", () => {
  it("is emitted next to check-async.js and runs", { timeout: 120_000 }, async () => {
    const cache = join(root, "node_modules", ".cache");
    mkdirSync(cache, { recursive: true });
    const out = mkdtempSync(join(cache, "worker-build-"));
    try {
      execFileSync(
        join(root, "..", "..", "node_modules", ".bin", "tsc"),
        ["-p", "tsconfig.build.json", "--outDir", out, "--tsBuildInfoFile", "null"],
        { cwd: root, stdio: "pipe" },
      );
      expect(existsSync(join(out, "backup", "check-worker.js"))).toBe(true);
      expect(existsSync(join(out, "backup", "check-async.js"))).toBe(true);

      const missing = join(out, "nope.db");
      const mod = (await import(join(out, "backup", "check-async.js"))) as {
        checkDatabaseFileAsync: (p: string) => Promise<{ ok: boolean; problems: string[] }>;
      };
      const res = await mod.checkDatabaseFileAsync(missing);
      // The worker ran (a missing file is a normal failed check, not a spawn failure).
      expect(res.ok).toBe(false);
      expect(res.problems.join(" ")).not.toMatch(/check worker (failed|exited)/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
