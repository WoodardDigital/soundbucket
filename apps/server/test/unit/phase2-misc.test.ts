import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { checkSnapshotCounts } from "../../src/db/check.js";
import { openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { Scheduler } from "../../src/jobs/scheduler.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { probeUrl } from "../../src/scan/probe.js";

const base = {
  SB_S3_ENDPOINT: "http://localhost:9000",
  SB_S3_BUCKET: "media",
  SB_S3_ACCESS_KEY_ID: "AKID",
  SB_S3_SECRET_ACCESS_KEY: "SECRET",
  SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
  SB_PUBLIC_URL: "https://sb.example.test",
};

describe("phase 2 config", () => {
  it("has the documented defaults", () => {
    const c = loadConfig(base);
    expect(c.scan).toMatchObject({
      cron: "0 */6 * * *",
      onStart: true,
      probeConcurrency: 3,
      probeTimeoutSeconds: 60,
      missingGraceHours: 72,
      ffprobePath: "ffprobe",
      ffmpegPath: "ffmpeg",
    });
    expect(c.stream.urlTtlSeconds).toBe(1800);
    expect(c.downloads).toEqual({ maxPerUser: 2, maxBgPerUser: 6 });
    expect(c.artDir).toBe("/data/art");
    expect(c.audnexus).toEqual({ enabled: false, url: "https://api.audnex.us", region: "us" });
    expect(c.webDir).toBeUndefined();
  });
  it("validates ranges", () => {
    expect(() => loadConfig({ ...base, SB_SCAN_PROBE_CONCURRENCY: "9" })).toThrow(
      /SB_SCAN_PROBE_CONCURRENCY/,
    );
    expect(() => loadConfig({ ...base, SB_STREAM_URL_TTL_SECONDS: "10" })).toThrow(
      /SB_STREAM_URL_TTL_SECONDS/,
    );
    expect(() => loadConfig({ ...base, SB_DOWNLOAD_MAX_PER_USER: "0" })).toThrow(
      /SB_DOWNLOAD_MAX_PER_USER/,
    );
    expect(() => loadConfig({ ...base, SB_DOWNLOAD_MAX_BG_PER_USER: "17" })).toThrow(
      /SB_DOWNLOAD_MAX_BG_PER_USER/,
    );
    expect(() => loadConfig({ ...base, SB_SCAN_CRON: "nope" })).toThrow(/SB_SCAN_CRON/);
    const c = loadConfig({
      ...base,
      SB_ART_DIR: "/x/art",
      SB_WEB_DIR: "/app/web",
      SB_AUDNEXUS_ENABLED: "true",
      SB_DOWNLOAD_MAX_BG_PER_USER: "8",
    });
    expect(c).toMatchObject({
      artDir: "/x/art",
      webDir: "/app/web",
      downloads: { maxBgPerUser: 8 },
    });
    expect(c.audnexus.enabled).toBe(true);
  });
  it("parses SB_DEV_NO_CACHE (default off) and warns when on", () => {
    const off = loadConfig(base);
    expect(off.devNoCache).toBe(false);
    expect(off.warnings.some((w) => w.includes("SB_DEV_NO_CACHE"))).toBe(false);
    const on = loadConfig({ ...base, SB_DEV_NO_CACHE: "true" });
    expect(on.devNoCache).toBe(true);
    expect(on.warnings.some((w) => w.includes("SB_DEV_NO_CACHE"))).toBe(true);
    expect(() => loadConfig({ ...base, SB_DEV_NO_CACHE: "maybe" })).toThrow(/SB_DEV_NO_CACHE/);
  });
});

describe("scheduler scan job", () => {
  it("starts scans through the callback and never throws", () => {
    const run = vi.fn();
    const s = new Scheduler({
      backup: { create: vi.fn(), verify: vi.fn(), list: vi.fn() } as never,
      logger: createSilentLogger(),
      metrics: { backupFailures: { inc: vi.fn() } } as never,
      cron: "0 3 * * *",
      verifyCron: "0 4 * * 0",
      maxAgeHours: 0,
      scan: { cron: "0 */6 * * *", run },
    });
    s.runScanJob();
    expect(run).toHaveBeenCalledTimes(1);
    run.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(() => s.runScanJob()).not.toThrow();
  });
});

describe("backup sanity counts", () => {
  let dir: string | undefined;
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  it("fails a snapshot that is empty where the live database has rows", () => {
    dir = mkdtempSync(join(tmpdir(), "sb-san-"));
    const o = openDatabase(join(dir, "t.db"));
    migrate(o.db);
    o.sqlite
      .prepare(
        "INSERT INTO users (id, username, password_hash, password_changed_at, created_at, updated_at) VALUES ('u','u','x',1,1,1)",
      )
      .run();
    expect(checkSnapshotCounts(o.sqlite, { items: 0, progress: 0, bookmarks: 0 })).toEqual([]);
    o.sqlite
      .prepare(
        "INSERT INTO progress (user_id, target_type, target_id, position_ms, duration_ms, is_finished, client_updated_at, server_updated_at) VALUES ('u','book','x',1,2,0,1,1)",
      )
      .run();
    const problems = checkSnapshotCounts(o.sqlite, { items: 0, progress: 0, bookmarks: 0 });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("progress");
    expect(checkSnapshotCounts(o.sqlite, { items: 0, progress: 1, bookmarks: 0 })).toEqual([]);
    expect(checkSnapshotCounts(o.sqlite, {})).toEqual([]); // a pre-phase-2 snapshot
    o.close();
  });

  it("has FTS5 compiled in", () => {
    const db = new Database(":memory:");
    expect(() => db.exec("CREATE VIRTUAL TABLE t USING fts5(a)")).not.toThrow();
    db.close();
  });
});

describe("probe redaction", () => {
  it("never leaks a presigned URL signature, even when ffprobe fails on it", async () => {
    const url =
      "http://127.0.0.1:1/bucket/key.m4b?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=0123456789abcdef0123456789abcdef";
    const out = await probeUrl(url, {
      ffprobePath: "ffprobe",
      timeoutMs: 15_000,
      userAgent: "SoundBucket/test",
    });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.error).not.toContain("X-Amz-Signature");
      expect(out.error).not.toContain("0123456789abcdef");
      expect(out.error.length).toBeLessThanOrEqual(300);
    }
  });
  it("reports a missing binary and a timeout as failures", async () => {
    const missing = await probeUrl("http://127.0.0.1:1/x", {
      ffprobePath: "/nonexistent/ffprobe",
      timeoutMs: 5000,
      userAgent: "x",
    });
    expect(missing.ok).toBe(false);
    // A fake "ffprobe" that ignores its arguments and hangs: killed at the timeout.
    const script = join(mkdtempSync(join(tmpdir(), "sb-fake-")), "ffprobe");
    writeFileSync(script, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(script, 0o755);
    const slow = await probeUrl("http://127.0.0.1:1/x.mp3", {
      ffprobePath: script,
      timeoutMs: 100,
      userAgent: "x",
    });
    expect(slow.ok).toBe(false);
    if (!slow.ok) expect(slow.error).toContain("timed out");
  });
});

describe("review fixes", () => {
  it("a truncated listing without a continuation token fails instead of ending early", async () => {
    const { ObjectStore } = await import("../../src/storage/s3.js");
    const client = {
      send: vi.fn(async () => ({
        Contents: [{ Key: "lib/a.mp3", Size: 1 }],
        IsTruncated: true,
        NextContinuationToken: undefined,
      })),
    };
    const store = new ObjectStore(client as never, "b", true);
    const keys: string[] = [];
    await expect(
      (async () => {
        for await (const o of store.list("lib/")) keys.push(o.key);
      })(),
    ).rejects.toThrow(/truncated/);
    await expect(store.listPrefixes("lib/")).rejects.toThrow(/truncated/);
  });

  it("the HTML CSP forbids framing and plugins", async () => {
    const { buildCsp } = await import("../../src/http/web.js");
    const csp = buildCsp(undefined);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
  });
});

describe("CSP for the static PWA shell", () => {
  it("allows only the inline bootstrap script, by hash", async () => {
    const { buildCsp, inlineScriptHashes } = await import("../../src/http/web.js");
    const hashes = inlineScriptHashes(
      '<script src="/a.js"></script><script>boot()</script><script> </script>',
    );
    expect(hashes).toHaveLength(1);
    expect(buildCsp(undefined, hashes)).toContain(`script-src 'self' ${hashes[0]}`);
  });
});
