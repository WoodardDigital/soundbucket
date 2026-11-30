import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startApp } from "../../src/app.js";
import { EXIT_FAILURE, EXIT_OK, runCli } from "../../src/cli.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { FAKE_API_KEY, FakeLidarr } from "../fakes/lidarr.js";

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

let dir: string;
let fake: FakeLidarr;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sb-lidarr-cli-"));
  fake = await new FakeLidarr().start();
});
afterEach(async () => {
  await fake.stop();
  rmSync(dir, { recursive: true, force: true });
});

const env = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  SB_DATA_DIR: join(dir, "data"),
  SB_HOST: "127.0.0.1",
  SB_PORT: "8099",
  SB_S3_ENDPOINT: "http://127.0.0.1:9",
  SB_S3_BUCKET: "media",
  SB_S3_ACCESS_KEY_ID: "x",
  SB_S3_SECRET_ACCESS_KEY: "y",
  SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
  SB_PUBLIC_URL: "https://sb.example.test",
  SB_BACKUP_TARGET: "local",
  SB_LIDARR_URL: fake.url,
  SB_LIDARR_API_KEY: FAKE_API_KEY,
  SB_LIDARR_LIBRARY_ID: "no-such-library",
  SB_LIDARR_ROOT_FOLDER: "/music",
  ...over,
});

async function cli(args: string[], e: NodeJS.ProcessEnv) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, { out: (l) => out.push(l), err: (l) => err.push(l), env: e });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("soundbucket lidarr", () => {
  it("test: everything fine", async () => {
    const r = await cli(["lidarr", "test"], env());
    expect(r.err).toBe("");
    expect(r.code).toBe(EXIT_OK);
    expect(r.out).toContain("reachable, version 2.9.6.4552");
    expect(r.out).toContain("everything checks out");
    expect(r.out + r.err).not.toContain(FAKE_API_KEY);
  });

  it("test: explains a root folder mismatch, a wrong key and an unreachable Lidarr in plain words", async () => {
    const wrongRoot = await cli(["lidarr", "test"], env({ SB_LIDARR_ROOT_FOLDER: "/data/music" }));
    expect(wrongRoot.code).toBe(EXIT_FAILURE);
    expect(wrongRoot.err).toContain('no usable root folder "/data/music"');
    const wrongKey = await cli(["lidarr", "test"], env({ SB_LIDARR_API_KEY: "nope" }));
    expect(wrongKey.code).toBe(EXIT_FAILURE);
    expect(wrongKey.err).toContain("refused the API key");
    const profile = await cli(["lidarr", "test"], env({ SB_LIDARR_QUALITY_PROFILE: "Lossless" }));
    expect(profile.err).toContain('no quality profile named "Lossless"');
    await fake.stop();
    const down = await cli(["lidarr", "test"], env());
    expect(down.code).toBe(EXIT_FAILURE);
    expect(down.err).toContain("Cannot reach Lidarr");
    fake = await new FakeLidarr().start();
  });

  it("status prints the admin report without the key", async () => {
    const r = await cli(["lidarr", "status"], env());
    expect(r.code).toBe(EXIT_OK);
    expect(JSON.parse(r.out)).toMatchObject({
      configured: true,
      reachable: true,
      rootFolderOk: true,
    });
    expect(r.out).not.toContain(FAKE_API_KEY);
  });

  it("refuses when Lidarr is not configured", async () => {
    const e = env();
    delete e.SB_LIDARR_URL;
    const r = await cli(["lidarr", "status"], e);
    expect(r.code).toBe(EXIT_FAILURE);
    expect(r.err).toContain("not configured");
  });
});

describe("startApp", () => {
  it("fails at startup when SB_LIDARR_LIBRARY_ID is not a library", async () => {
    await expect(
      startApp({
        logger: createSilentLogger(),
        probe: async () => ({ ok: true, detail: "fake" }),
        catchUpDelayMs: 3_600_000,
        env: env({ SB_PORT: String(await freePort()) }),
      }),
    ).rejects.toThrow(/SB_LIDARR_LIBRARY_ID: no library with id/);
  });

  it("with Lidarr unset nothing is created and nothing polls", async () => {
    const e = env();
    for (const k of Object.keys(e)) if (k.startsWith("SB_LIDARR_")) delete e[k];
    const app = await startApp({
      logger: createSilentLogger(),
      probe: async () => ({ ok: true, detail: "fake" }),
      catchUpDelayMs: 3_600_000,
      env: { ...e, SB_PORT: String(await freePort()) },
    });
    try {
      expect(app.lidarr).toBeNull();
      expect(fake.calls).toHaveLength(0);
      const res = await app.server.inject({ method: "GET", url: "/api/requests/search?q=abc" });
      expect(res.statusCode).toBe(401);
      const hook = await app.server.inject({
        method: "POST",
        url: "/api/hooks/lidarr",
        payload: {},
      });
      expect(hook.statusCode).toBe(404);
      expect(hook.json().error.code).toBe("lidarr_disabled");
      const metrics = await app.metrics.registry.metrics();
      expect(metrics).not.toContain("sb_lidarr_up");
    } finally {
      await app.stop();
    }
  });
});
