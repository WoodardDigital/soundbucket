import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LightMyRequestResponse } from "fastify";
import { pino } from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type OpenedDb, openDatabase } from "../../src/db/client.js";
import { migrate } from "../../src/db/migrate.js";
import { createReadiness, type ReadinessDeps } from "../../src/http/checks.js";
import { ANDROID_PACKAGE, buildServer, maskSecretPath } from "../../src/http/server.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createMetrics } from "../../src/metrics.js";

let dir: string;
let opened: OpenedDb;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-http-"));
  opened = openDatabase(join(dir, "t.db"));
  migrate(opened.db);
});
afterEach(() => {
  try {
    opened.close();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
});

const BEARER = { authorization: "Bearer tok" };
/** `/readyz` with the metrics token: the full report. */
const full = (app: { inject: (o: object) => Promise<LightMyRequestResponse> }) =>
  app.inject({ url: "/readyz", headers: BEARER });

function make(over: Partial<ReadinessDeps> = {}, token: string | null = "tok", hsts?: boolean) {
  const metrics = createMetrics({ version: "1.2.3", dbPath: join(dir, "t.db") });
  const clock = { t: Date.parse("2026-01-02T00:00:00Z") };
  const calls = { head: 0 };
  const deps: ReadinessDeps = {
    sqlite: opened.sqlite,
    media: {
      headBucket: async () => {
        calls.head++;
      },
    },
    ffprobe: { ok: true, detail: "ffprobe 7" },
    listBackups: async () => [{ date: new Date(clock.t - 3_600_000) }],
    maxAgeHours: 24,
    now: () => clock.t,
    ...over,
  };
  const app = buildServer({
    logger: createSilentLogger(),
    metrics,
    readiness: createReadiness(deps),
    version: "1.2.3",
    metricsToken: token ?? undefined,
    hsts,
  });
  return { app, metrics, clock, calls };
}

describe("http", () => {
  it("/healthz is liveness only", async () => {
    const { app } = make({
      media: {
        headBucket: async () => {
          throw new Error("down");
        },
      },
    });
    const res = await app.inject("/healthz");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("/readyz 200 with all checks", async () => {
    const { app } = make();
    const res = await full(app);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("ok");
    expect(body.checks).not.toHaveProperty("cors");
    expect(Object.keys(body.checks).sort()).toEqual(["backups", "db", "ffprobe", "storage"]);
    expect(body.checks.db).toMatchObject({ ok: true, required: true });
    expect(body.checks.ffprobe.required).toBe(true);
    expect(body.checks.storage.required).toBe(false);
    expect(body.checks.backups.required).toBe(false);
  });

  it("/readyz 503 when the required ffprobe check fails", async () => {
    const { app } = make({ ffprobe: { ok: false, detail: "missing" } });
    const res = await full(app);
    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe("unavailable");
    expect(res.json().checks.ffprobe.ok).toBe(false);
  });

  it("/readyz is 200 'degraded' when the bucket is unreachable (storage is not required)", async () => {
    const { app } = make({ media: { headBucket: async () => Promise.reject(new Error("nope")) } });
    const res = await full(app);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("degraded");
    expect(body.checks.storage).toMatchObject({ ok: false, required: false });
    expect(body.checks.db.ok).toBe(true);
  });

  it("/readyz still 503 when the db fails even if storage is fine, and when both fail", async () => {
    const { app } = make({ media: { headBucket: async () => Promise.reject(new Error("x")) } });
    opened.close();
    const res = await full(app);
    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe("unavailable");
  });

  it("/readyz 503 when the db is unusable", async () => {
    const { app } = make();
    opened.close();
    expect((await full(app)).statusCode).toBe(503);
  });

  it("non-required failures (backups) do not cause 503", async () => {
    const { app } = make({
      listBackups: async () => [],
      media: { headBucket: async () => {} },
    });
    const res = await full(app);
    expect(res.statusCode).toBe(200);
    expect(res.json().checks.backups.ok).toBe(false);
    expect(res.json().status).toBe("degraded");
  });

  it("flags stale backups and failed verification", async () => {
    const { app } = make({ listBackups: async () => [{ date: new Date("2025-12-01T00:00:00Z") }] });
    expect((await full(app)).json().checks.backups.ok).toBe(false);

    const fresh = make();
    opened.sqlite
      .prepare("INSERT INTO backup_runs (kind, started_at, ok) VALUES ('verify', 1, 0)")
      .run();
    const body = (await full(fresh.app)).json();
    expect(body.checks.backups.detail).toContain("verification failed");
  });

  it("caches storage for 30 s", async () => {
    const { app, clock, calls } = make();
    await full(app);
    await full(app);
    expect(calls.head).toBe(1);
    clock.t += 31_000;
    await full(app);
    expect(calls.head).toBe(2);
  });

  it("/metrics: open without a token, enforced with one", async () => {
    const open = make({}, null);
    const ok = await open.app.inject("/metrics");
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain("sb_build_info");

    const { app } = make({}, "s3cret");
    expect((await app.inject("/metrics")).statusCode).toBe(401);
    expect(
      (await app.inject({ url: "/metrics", headers: { authorization: "Bearer wrong" } }))
        .statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ url: "/metrics", headers: { authorization: "s3cret" } })).statusCode,
    ).toBe(401);
    const good = await app.inject({ url: "/metrics", headers: { authorization: "Bearer s3cret" } });
    expect(good.statusCode).toBe(200);
  });

  it("/api/version reports the version and passkey availability only (no Node version)", async () => {
    const { app } = make();
    expect((await app.inject("/api/version")).json()).toEqual({
      version: "1.2.3",
      passkeys: { available: false, rpId: null },
    });
  });

  it("/readyz gives anonymous callers only the status and failing check names", async () => {
    const { app } = make({
      ffprobe: { ok: false, detail: "ffprobe version 7.1 at /usr/bin/ffprobe" },
      listBackups: async () => [],
    });
    for (const headers of [{}, { authorization: "Bearer wrong" }]) {
      const res = await app.inject({ url: "/readyz", headers });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: "unavailable", failing: ["ffprobe", "backups"] });
      expect(res.body).not.toContain("/usr/bin");
    }
    const withToken = await full(app);
    expect(withToken.statusCode).toBe(503);
    expect(withToken.json().checks.ffprobe.detail).toContain("/usr/bin/ffprobe");
    const ok = make();
    expect((await ok.app.inject("/readyz")).json()).toEqual({ status: "ok" });
  });

  it("/readyz never gives the detail when no metrics token is configured", async () => {
    const { app } = make({}, null);
    const res = await app.inject({ url: "/readyz", headers: BEARER });
    expect(res.json()).toEqual({ status: "ok" });
  });

  it("sends HSTS on every response only when the public URL is https", async () => {
    const on = make({}, "tok", true);
    for (const url of ["/healthz", "/readyz", "/api/version", "/api/nope", "/metrics"]) {
      const res = await on.app.inject(url);
      expect(res.headers["strict-transport-security"], url).toBe("max-age=31536000");
    }
    const off = make();
    for (const url of ["/healthz", "/api/version", "/api/nope"]) {
      expect((await off.app.inject(url)).headers["strict-transport-security"], url).toBeUndefined();
    }
  });

  it("sends X-Content-Type-Options: nosniff on every response, /api included", async () => {
    const { app } = make();
    for (const url of ["/healthz", "/readyz", "/api/version", "/api/nope", "/metrics", "/x"]) {
      const res = await app.inject(url);
      expect(res.headers["x-content-type-options"], url).toBe("nosniff");
    }
  });

  it("masks reset tokens and invite codes in the request log", async () => {
    expect(maskSecretPath("/reset/abc123")).toBe("/reset/[redacted]");
    expect(maskSecretPath("/invite/CODE-1/")).toBe("/invite/[redacted]");
    expect(maskSecretPath("/s/tok")).toBe("/s/[redacted]");
    expect(maskSecretPath("/%72eset/abc123")).toBe("/reset/[redacted]");
    expect(maskSecretPath("/library/abc")).toBe("/library/abc");
    expect(maskSecretPath("/reset")).toBe("/reset");
    expect(maskSecretPath("/%E0%A4%A")).toBe("/%E0%A4%A");
    expect(maskSecretPath(`/${"a".repeat(300)}`)).toHaveLength(200);

    const lines: Record<string, unknown>[] = [];
    const logger = pino(
      { level: "info" },
      { write: (l: string) => void lines.push(JSON.parse(l)) },
    );
    const app = buildServer({
      logger,
      metrics: createMetrics({ version: "1", dbPath: join(dir, "t.db") }),
      readiness: createReadiness({
        sqlite: opened.sqlite,
        media: { headBucket: async () => undefined },
        ffprobe: { ok: true, detail: "x" },
        listBackups: async () => [],
        maxAgeHours: 24,
      }),
      version: "1",
    });
    await app.inject("/reset/secret-token-value?x=1");
    await app.inject("/invite/secret-invite-code");
    await app.inject("/nope/kept");
    const text = JSON.stringify(lines);
    expect(text).not.toContain("secret-token-value");
    expect(text).not.toContain("secret-invite-code");
    expect(lines.map((l) => l.path).filter(Boolean)).toEqual([
      "/reset/[redacted]",
      "/invite/[redacted]",
      "/nope/kept",
    ]);
  });

  it("records the route template, not the raw URL", async () => {
    const { app, metrics } = make();
    await app.inject("/healthz?x=1");
    await app.inject("/nope/123");
    const text = await metrics.registry.metrics();
    expect(text).toMatch(
      /sb_http_request_duration_seconds_count\{method="GET",route="\/healthz",status="200"\} 1/,
    );
    expect(text).toContain('route="unmatched",status="404"');
    expect(text).not.toContain("/nope/123");
  });

  it("sends Cache-Control: no-store on /api/*, /readyz, /healthz and /metrics", async () => {
    const { app } = make();
    for (const url of ["/api/version", "/api/nope", "/readyz", "/healthz", "/metrics"]) {
      const res = await app.inject(url);
      expect(res.headers["cache-control"], url).toBe("no-store");
    }
    const failing = make({ ffprobe: { ok: false, detail: "x" } });
    expect((await failing.app.inject("/readyz")).headers["cache-control"]).toBe("no-store");
  });

  it("a hung bucket makes /readyz degraded (200) after the check timeout instead of hanging", async () => {
    const never = () => new Promise<never>(() => {});
    const { app } = make({
      media: { headBucket: never },
      listBackups: never,
      checkTimeoutMs: 50,
    });
    const res = await full(app);
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("degraded");
    expect(res.json().checks.storage.detail).toContain("timed out");
  });
});

describe("/.well-known/assetlinks.json", () => {
  const FP = `${"AB:".repeat(31)}CD`;
  const build = (androidCertSha256?: string[], webDir?: string) =>
    buildServer({
      logger: createSilentLogger(),
      metrics: createMetrics({ version: "t", dbPath: join(dir, "t.db") }),
      readiness: async () => ({ status: "ok", checks: {} as never }),
      version: "t",
      androidCertSha256,
      web: webDir ? { webDir } : undefined,
    });

  it("serves the statement for the configured fingerprints, cacheable, as application/json", async () => {
    const web = join(dir, "web");
    mkdirSync(web);
    writeFileSync(join(web, "index.html"), "<!doctype html><title>x</title>");
    for (const app of [build([FP, `${"01:".repeat(31)}23`]), build([FP], web)]) {
      const r = await app.inject({ method: "GET", url: "/.well-known/assetlinks.json" });
      expect(r.statusCode).toBe(200);
      expect(r.headers["content-type"]).toBe("application/json");
      expect(r.headers["cache-control"]).toBe("public, max-age=3600");
      const body = r.json();
      expect(body).toHaveLength(1);
      expect(body[0]).toEqual({
        relation: [
          "delegate_permission/common.handle_all_urls",
          "delegate_permission/common.get_login_creds",
        ],
        target: {
          namespace: "android_app",
          package_name: ANDROID_PACKAGE,
          sha256_cert_fingerprints: expect.arrayContaining([FP]),
        },
      });
      expect(ANDROID_PACKAGE).toBe("com.woodarddigital.soundbucket");
    }
    const two = await build([FP, `${"01:".repeat(31)}23`]).inject({
      method: "GET",
      url: "/.well-known/assetlinks.json",
    });
    expect(two.json()[0].target.sha256_cert_fingerprints).toEqual([FP, `${"01:".repeat(31)}23`]);
  });

  it("is 404 when SB_ANDROID_CERT_SHA256 is unset (with or without the web app)", async () => {
    const web = join(dir, "web");
    mkdirSync(web);
    writeFileSync(join(web, "index.html"), "<!doctype html><title>x</title>");
    mkdirSync(join(web, ".well-known"));
    writeFileSync(join(web, ".well-known", "assetlinks.json"), "[]");
    for (const app of [build(), build([]), build(undefined, web)]) {
      const r = await app.inject({ method: "GET", url: "/.well-known/assetlinks.json" });
      expect(r.statusCode).toBe(404);
    }
  });
});
