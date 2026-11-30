import { afterEach, describe, expect, it } from "vitest";
import { type HttpEnv, makeHttpEnv } from "../helpers/http-env.js";

let e: HttpEnv;
afterEach(async () => {
  await e?.cleanup();
});

const none = { requireTotp: "none" as const };
const report = {
  kind: "download",
  message: "DataCloneError: could not be cloned",
  stack: "Error\n    at a (https://app.example/x.js:1:2)",
  page: "/albums/abc",
  appVersion: "1.2.3",
  context: { target: "album", reason: "other" },
};

const clientErrorLogs = () => e.logs.filter((l) => l.msg === "client error");
const requestLogs = () => e.logs.filter((l) => l.msg === "request");
const counter = async () =>
  (await e.metrics.registry.getSingleMetricAsString("sb_client_errors_total")).split("\n");

describe("POST /api/client-errors", () => {
  it("logs a signed-in report with the user id and answers 204", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    const res = await e.api.post("/api/client-errors", report, {
      cookie,
      headers: { "user-agent": "Mozilla/5.0 (Linux; Android 14) Chrome/130.0.0.0 Mobile Safari" },
    });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe("");
    const [line, ...rest] = clientErrorLogs();
    expect(rest).toEqual([]);
    expect(line).toMatchObject({
      level: 40,
      user: a.id,
      device: "Android Chrome 130",
      clientError: report,
    });
    expect(JSON.stringify(line)).not.toContain("Mozilla");
    expect(JSON.stringify(line)).not.toContain(cookie.split("=")[1] as string);
  });

  it("accepts a bearer session", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const { token } = await e.loginDevice(a);
    const res = await e.api.post("/api/client-errors", report, { bearer: token });
    expect(res.statusCode).toBe(204);
    expect(clientErrorLogs()[0]?.user).toBe(a.id);
  });

  it("accepts a signed-out report, without a user", async () => {
    e = makeHttpEnv({ auth: none });
    const res = await e.api.post("/api/client-errors", report);
    expect(res.statusCode).toBe(204);
    const line = clientErrorLogs()[0];
    expect(line).toBeDefined();
    expect(line).not.toHaveProperty("user");
    expect(line?.device).toBe("lightMyRequest"); // the test client's UA, via the product-name fallback
  });

  it("keeps the CSRF rule for cookie requests", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    const res = await e.api.post("/api/client-errors", report, {
      cookie,
      origin: "https://evil.example",
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("csrf_rejected");
    expect(clientErrorLogs()).toEqual([]);
  });

  it("rejects invalid bodies with 400 and the usual error shape", async () => {
    e = makeHttpEnv({ auth: none });
    const bad: unknown[] = [
      {},
      { ...report, kind: "nope" },
      { ...report, message: "" },
      { ...report, message: "x".repeat(501) },
      { ...report, stack: "x".repeat(4001) },
      { ...report, extra: 1 },
      { ...report, context: { a: { nested: 1 } } },
      { ...report, context: { ["k".repeat(41)]: 1 } },
      { ...report, context: { a: "x".repeat(201) } },
      {
        ...report,
        context: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i}`, i])),
      },
    ];
    for (const body of bad) {
      const res = await e.api.post("/api/client-errors", body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(res.json().error.code).toBe("invalid_request");
    }
    expect(clientErrorLogs()).toEqual([]);
  });

  it("accepts 12 context keys and the maximum lengths", async () => {
    e = makeHttpEnv({ auth: none });
    const res = await e.api.post("/api/client-errors", {
      ...report,
      message: "m".repeat(500),
      stack: "s".repeat(4000),
      context: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, "v".repeat(200)])),
    });
    expect(res.statusCode).toBe(204);
  });

  it("refuses a body over 16 KiB with 413", async () => {
    e = makeHttpEnv({ auth: none });
    const res = await e.api.post("/api/client-errors", { ...report, stack: "x".repeat(17_000) });
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe("payload_too_large");
    expect(clientErrorLogs()).toEqual([]);
  });

  it("redacts query strings, bearer tokens and X-Amz parameters; keeps only the page path", async () => {
    e = makeHttpEnv({ auth: none });
    const res = await e.api.post("/api/client-errors", {
      kind: "error",
      message:
        "GET https://s3.example/b/k.mp3?X-Amz-Signature=SIGSECRET&X-Amz-Credential=AKIASECRET",
      stack:
        "Error\n at f (https://s3.example/b/k.mp3?X-Amz-Signature=SIGSECRET)\n Bearer TOKENSECRET",
      page: "/books/1?token=PAGESECRET#hash",
      appVersion: "1",
      context: {
        url: "https://s3.example/b/k.mp3?X-Amz-Signature=SIGSECRET",
        note: "&X-Amz-Date=DATESECRET",
      },
    });
    expect(res.statusCode).toBe(204);
    const text = JSON.stringify(clientErrorLogs());
    expect(text).not.toMatch(/SIGSECRET|AKIASECRET|TOKENSECRET|PAGESECRET|DATESECRET|#hash/);
    const ce = clientErrorLogs()[0]?.clientError as Record<string, unknown>;
    expect(ce.page).toBe("/books/1");
    expect(ce.message).toBe("GET https://s3.example/b/k.mp3?…");
  });

  it("limits to 30 per 10 minutes per client IP when signed out, then answers 429", async () => {
    e = makeHttpEnv({ auth: none });
    for (let i = 0; i < 30; i++) {
      expect((await e.api.post("/api/client-errors", report, { ip: "192.0.2.1" })).statusCode).toBe(
        204,
      );
    }
    const refused = await e.api.post("/api/client-errors", report, { ip: "192.0.2.1" });
    expect(refused.statusCode).toBe(429);
    expect(refused.headers["retry-after"]).toBeDefined();
    expect(refused.json().error.code).toBe("rate_limited");
    expect(clientErrorLogs()).toHaveLength(30); // the refused one logged nothing more
    // another address is unaffected
    expect((await e.api.post("/api/client-errors", report, { ip: "192.0.2.2" })).statusCode).toBe(
      204,
    );
    // and the window ends
    e.clock.t += 10 * 60_000 + 1000;
    expect((await e.api.post("/api/client-errors", report, { ip: "192.0.2.1" })).statusCode).toBe(
      204,
    );
  });

  it("limits per session when signed in, whatever the IP", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const { token } = await e.loginDevice(a);
    for (let i = 0; i < 30; i++) {
      await e.api.post("/api/client-errors", report, { bearer: token, ip: `192.0.2.${i + 1}` });
    }
    const refused = await e.api.post("/api/client-errors", report, {
      bearer: token,
      ip: "198.51.100.9",
    });
    expect(refused.statusCode).toBe(429);
    // a signed-out caller from that address has its own bucket
    expect(
      (await e.api.post("/api/client-errors", report, { ip: "198.51.100.9" })).statusCode,
    ).toBe(204);
  });

  it("counts accepted reports by kind in sb_client_errors_total", async () => {
    e = makeHttpEnv({ auth: none });
    await e.api.post("/api/client-errors", report);
    await e.api.post("/api/client-errors", report);
    await e.api.post("/api/client-errors", { ...report, kind: "playback" });
    await e.api.post("/api/client-errors", { ...report, kind: "nope" }); // invalid: not counted
    const lines = await counter();
    expect(lines).toContain('sb_client_errors_total{kind="download"} 2');
    expect(lines).toContain('sb_client_errors_total{kind="playback"} 1');
  });
});

describe("request log line", () => {
  it("carries user and device when signed in, and omits user when signed out", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    const ua =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1";
    e.logs.length = 0;
    await e.api.get("/api/me", { cookie, headers: { "user-agent": ua } });
    await e.api.get("/api/version", { headers: { "user-agent": ua } });
    const [signedIn, signedOut] = requestLogs();
    expect(signedIn).toMatchObject({
      method: "GET",
      route: "/api/me",
      status: 200,
      user: a.id,
      device: "iPhone Safari 26",
    });
    expect(signedOut).toMatchObject({ route: "/api/version", device: "iPhone Safari 26" });
    expect(signedOut).not.toHaveProperty("user");
    expect(signedIn).not.toHaveProperty("path");
    expect(JSON.stringify(e.logs)).not.toContain("AppleWebKit");
  });

  it("logs the path (no query, at most 200 chars) of an unmatched route", async () => {
    e = makeHttpEnv({ auth: none });
    e.logs.length = 0;
    await e.api.get("/wp-login.php?redirect=secret-token");
    await e.api.get(`/${"a".repeat(300)}`);
    const [first, second] = requestLogs();
    expect(first).toMatchObject({ route: "unmatched", status: 404, path: "/wp-login.php" });
    expect(JSON.stringify(first)).not.toContain("secret-token");
    expect(String(second?.path)).toHaveLength(200);
  });
});
