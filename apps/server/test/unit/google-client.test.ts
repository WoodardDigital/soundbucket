import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { GoogleClient } from "../../src/google/client.js";
import {
  GOOGLE_HOSTS,
  googleFetchPolicy,
  PRODUCTION_ENDPOINTS,
} from "../../src/google/endpoints.js";
import {
  backoffMs,
  classify,
  classifyTokenError,
  GoogleError,
  parseRetryAfter,
} from "../../src/google/errors.js";
import { CredentialLimiters, TokenBucket } from "../../src/google/rate.js";
import {
  createSafeFetch,
  FetchError,
  type SafeResponse,
  type Transport,
  type TransportRequest,
} from "../../src/podcasts/safe-fetch.js";

const gerr = (reason: string) => ({ error: { errors: [{ reason }] } });

describe("classify (6a.3 table)", () => {
  const cases: [number, unknown, string, boolean][] = [
    [401, gerr("authError"), "token_expired", true],
    [403, gerr("rateLimitExceeded"), "rate_limited", true],
    [403, gerr("userRateLimitExceeded"), "rate_limited", true],
    [403, gerr("sharingRateLimitExceeded"), "rate_limited", true],
    [429, {}, "rate_limited", true],
    [403, gerr("dailyLimitExceeded"), "quota_day", false],
    [403, gerr("quotaExceeded"), "quota_day", false],
    [403, gerr("downloadQuotaExceeded"), "download_quota", false],
    [403, gerr("storageQuotaExceeded"), "drive_full", false],
    [403, gerr("insufficientFilePermissions"), "not_found", false],
    [403, gerr("forbidden"), "not_found", false],
    [403, gerr("somethingNew"), "not_found", false],
    [404, gerr("notFound"), "not_found", false],
    [403, gerr("cannotDownloadAbusiveFile"), "unplayable", false],
    [403, gerr("fileNotDownloadable"), "unplayable", false],
    [400, gerr("invalid"), "token_invalid", false],
    [400, gerr("badRequest"), "bad_request", false],
    [410, {}, "token_invalid", false],
    [500, {}, "transient", true],
    [503, {}, "transient", true],
    [308, undefined, "resume_incomplete", false],
  ];
  it.each(cases)("%s %j -> %s", (status, body, kind, retryable) => {
    const c = classify(status, body);
    expect(c.kind).toBe(kind);
    expect(c.retryable).toBe(retryable);
  });

  it("maps token endpoint errors", () => {
    expect(classifyTokenError(400, { error: "invalid_grant" }).kind).toBe("grant_revoked");
    for (const e of ["invalid_client", "unauthorized_client", "deleted_client"]) {
      expect(classifyTokenError(401, { error: e }).kind).toBe("client_invalid");
    }
    expect(classifyTokenError(503, {}).kind).toBe("transient");
  });

  it("never lets Google text into the error message or reason", () => {
    const body = {
      error: { message: "secret ya29.LEAK", errors: [{ reason: "x y z ya29.LEAK" }] },
    };
    const c = classify(403, body);
    expect(c.reason).toBe("");
    expect(new GoogleError(c.kind, c.reason).message).not.toContain("LEAK");
  });

  it("parses Retry-After and backs off with jitter", () => {
    expect(parseRetryAfter("7", 0)).toBe(7000);
    expect(parseRetryAfter(new Date(5000).toUTCString(), 1000)).toBe(4000);
    expect(parseRetryAfter("junk", 0)).toBeNull();
    expect(backoffMs(0, null, () => 1)).toBe(1000);
    expect(backoffMs(0, null, () => 0)).toBe(500);
    expect(backoffMs(10, null, () => 1)).toBe(32_000);
    expect(backoffMs(0, 9000, () => 1)).toBe(9000);
  });
});

describe("token bucket", () => {
  it("allows a burst of 16 then paces at the rate, and halves it after a penalty", () => {
    let t = 0;
    const b = new TokenBucket(8, () => t);
    for (let i = 0; i < 16; i++) expect(b.reserve()).toBe(0);
    expect(b.reserve()).toBe(125); // 1 token at 8/s
    t = 10_000;
    expect(b.reserve()).toBe(0);
    b.penalise();
    for (let i = 0; i < 15; i++) b.reserve();
    expect(b.reserve()).toBe(250); // 4/s while penalised
  });

  it("keeps credentials apart and opens a daily-quota circuit for one", async () => {
    const lim = new CredentialLimiters({ rps: 1, now: () => 0, sleep: async () => undefined });
    lim.openCircuit("a");
    await expect(lim.acquire("a")).rejects.toMatchObject({ kind: "quota_day" });
    await expect(lim.acquire("b")).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------

function scripted(
  responses: { status: number; body?: unknown; headers?: Record<string, string> }[],
) {
  const calls: { url: string; auth?: string }[] = [];
  const fetchFn = vi.fn(async (o: { url: string; extraHeaders?: Record<string, string> }) => {
    calls.push({ url: o.url, auth: o.extraHeaders?.authorization });
    const r = responses.shift() ?? { status: 200, body: {} };
    return {
      status: r.status,
      headers: r.headers ?? {},
      body: Readable.from([Buffer.from(JSON.stringify(r.body ?? {}))]),
      finalUrl: new URL(o.url),
      host: "x",
      firstHop: null,
      redirects: 0,
      contentLength: null,
      destroy: () => undefined,
    } satisfies SafeResponse;
  });
  return { fetchFn, calls };
}

function clientWith(responses: Parameters<typeof scripted>[0]) {
  const s = scripted(responses);
  const sleeps: number[] = [];
  const limiters = new CredentialLimiters({ rps: 1000, sleep: async () => undefined });
  const penalise = vi.spyOn(limiters, "penalise");
  const client = new GoogleClient({
    endpoints: PRODUCTION_ENDPOINTS,
    limiters,
    userAgent: "SoundBucket/test",
    fetch: s.fetchFn as never,
    sleep: async (ms) => void sleeps.push(ms),
    random: () => 1,
  });
  const fresh: boolean[] = [];
  client.setTokenProvider(async (_id, fn, o) => {
    fresh.push(o?.fresh === true);
    return fn(o?.fresh ? "tok-2" : "tok-1");
  });
  return { client, ...s, sleeps, fresh, penalise, limiters };
}
const req = { op: "about", url: `${PRODUCTION_ENDPOINTS.driveApi}/about` } as const;

describe("GoogleClient retry policy", () => {
  it("backs off on rateLimitExceeded and recovers, halving its own credential's rate", async () => {
    const t = clientWith([
      { status: 403, body: gerr("rateLimitExceeded") },
      { status: 403, body: gerr("userRateLimitExceeded") },
      { status: 200, body: { ok: 1 } },
    ]);
    await expect(t.client.json({ credentialId: "c1" }, req)).resolves.toEqual({ ok: 1 });
    expect(t.sleeps).toEqual([1000, 2000]);
    expect(t.penalise).toHaveBeenCalledTimes(2);
  });

  it("honours Retry-After when larger and gives up after 5 rate-limit retries", async () => {
    const t = clientWith([
      { status: 429, headers: { "retry-after": "9" }, body: {} },
      { status: 200 },
    ]);
    await t.client.json({ credentialId: "c1" }, req);
    expect(t.sleeps[0]).toBe(9000);
    const always = clientWith(Array.from({ length: 10 }, () => ({ status: 429 })));
    await expect(always.client.json({ credentialId: "c1" }, req)).rejects.toMatchObject({
      kind: "rate_limited",
    });
    expect(always.fetchFn).toHaveBeenCalledTimes(6);
  });

  it("retries 5xx up to 4 times, then reports transient", async () => {
    const t = clientWith(Array.from({ length: 10 }, () => ({ status: 500 })));
    await expect(t.client.json({ credentialId: "c1" }, req)).rejects.toMatchObject({
      kind: "transient",
    });
    expect(t.fetchFn).toHaveBeenCalledTimes(5);
  });

  it("refreshes once on 401 and retries once", async () => {
    const t = clientWith([{ status: 401 }, { status: 200, body: { ok: true } }]);
    await expect(t.client.json({ credentialId: "c1" }, req)).resolves.toEqual({ ok: true });
    expect(t.fresh).toEqual([false, true]);
    expect(t.calls.map((c) => c.auth)).toEqual(["Bearer tok-1", "Bearer tok-2"]);
    const twice = clientWith([{ status: 401 }, { status: 401 }]);
    await expect(twice.client.json({ credentialId: "c1" }, req)).rejects.toMatchObject({
      kind: "token_expired",
    });
  });

  it("opens the credential circuit on dailyLimitExceeded and makes no further calls", async () => {
    const t = clientWith([{ status: 403, body: gerr("dailyLimitExceeded") }]);
    await expect(t.client.json({ credentialId: "c1" }, req)).rejects.toMatchObject({
      kind: "quota_day",
    });
    await expect(t.client.json({ credentialId: "c1" }, req)).rejects.toMatchObject({
      kind: "quota_day",
    });
    expect(t.fetchFn).toHaveBeenCalledTimes(1);
  });

  it("does not retry a 404 and maps it", async () => {
    const t = clientWith([{ status: 404, body: gerr("notFound") }]);
    await expect(t.client.json({ credentialId: "c1" }, req)).rejects.toMatchObject({
      kind: "not_found",
    });
    expect(t.fetchFn).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------------------------
// The production egress policy (hard rule 5): the Phase 4 SSRF suite pattern, with the "no
// connection made" spy.
// ---------------------------------------------------------------------------------------------

function policyFetch(redirects: Record<string, string> = {}) {
  const connections: TransportRequest[] = [];
  const resolved: string[] = [];
  const transport: Transport = async (r) => {
    connections.push(r);
    const next = redirects[`${r.hostHeader}${r.path}`];
    return {
      status: next ? 302 : 200,
      headers: next ? { location: next } : {},
      body: Readable.from([Buffer.from("{}")]),
    };
  };
  const fetch = createSafeFetch({
    ...googleFetchPolicy(PRODUCTION_ENDPOINTS),
    userAgent: "SoundBucket/test",
    transport,
    resolver: async (host) => {
      resolved.push(host);
      return [{ address: "142.250.80.42", family: 4 }];
    },
  });
  return { fetch, connections, resolved };
}

describe("production Google egress policy", () => {
  const refused = [
    "https://127.0.0.1/drive/v3/about",
    "https://localhost/drive/v3/about",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/",
    "https://[::1]/",
    "https://[2606:4700::1111]/",
    "https://www.googleapis.com.evil.test/drive/v3/about",
    "https://evilgoogleapis.com/drive/v3/about",
    "https://accounts.google.com/o/oauth2/v2/auth",
    "https://evil.test/token",
    "http://www.googleapis.com/drive/v3/about",
    "https://www.googleapis.com:8443/drive/v3/about",
    "https://user:pw@www.googleapis.com/drive/v3/about",
  ];
  it.each(refused)("refuses %s without connecting", async (url) => {
    const p = policyFetch();
    await expect(
      p.fetch({ url, purpose: "drive", extraHeaders: { authorization: "Bearer SECRET" } }),
    ).rejects.toBeInstanceOf(FetchError);
    expect(p.connections).toHaveLength(0);
  });

  it("allows exactly the two Google hosts and sends the bearer there", async () => {
    expect([...GOOGLE_HOSTS]).toEqual(["oauth2.googleapis.com", "www.googleapis.com"]);
    for (const url of [
      "https://www.googleapis.com/drive/v3/about",
      "https://oauth2.googleapis.com/token",
    ]) {
      const p = policyFetch();
      const r = await p.fetch({
        url,
        purpose: "drive",
        extraHeaders: { authorization: "Bearer T" },
      });
      r.body.resume();
      expect(r.status).toBe(200);
      expect(p.connections[0]?.headers.authorization).toBe("Bearer T");
    }
  });

  it("refuses redirects to private or foreign hosts after one connection", async () => {
    for (const target of [
      "https://169.254.169.254/",
      "https://127.0.0.1/",
      "https://evil.test/",
      "https://www.googleapis.com.evil.test/",
      "http://www.googleapis.com/x",
    ]) {
      const p = policyFetch({ "www.googleapis.com/drive/v3/files/1?alt=media": target });
      await expect(
        p.fetch({
          url: "https://www.googleapis.com/drive/v3/files/1?alt=media",
          purpose: "drive",
          extraHeaders: { authorization: "Bearer SECRET" },
        }),
      ).rejects.toBeInstanceOf(FetchError);
      expect(p.connections).toHaveLength(1);
    }
  });

  it("follows a redirect to googleusercontent.com but drops Authorization on the cross-host hop", async () => {
    const p = policyFetch({
      "www.googleapis.com/drive/v3/files/1?alt=media": "https://doc-0g.googleusercontent.com/m/abc",
    });
    const r = await p.fetch({
      url: "https://www.googleapis.com/drive/v3/files/1?alt=media",
      purpose: "drive",
      extraHeaders: { authorization: "Bearer SECRET" },
    });
    r.body.resume();
    expect(p.connections).toHaveLength(2);
    expect(p.connections[0]?.headers.authorization).toBe("Bearer SECRET");
    expect(p.connections[1]?.headers.authorization).toBeUndefined();
  });

  it("never replays a body-carrying request to a redirect target", async () => {
    const p = policyFetch({ "oauth2.googleapis.com/token": "https://oauth2.googleapis.com/other" });
    await expect(
      p.fetch({
        url: "https://oauth2.googleapis.com/token",
        purpose: "drive",
        method: "POST",
        body: "client_secret=S",
      }),
    ).rejects.toBeInstanceOf(FetchError);
    expect(p.connections).toHaveLength(1);
  });

  it("has no environment variable that redirects the Google endpoints", () => {
    const root = fileURLToPath(new URL("../../src", import.meta.url));
    const files: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    walk(root);
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      if (
        src.includes("googleapis.com") &&
        !f.endsWith("endpoints.ts") &&
        !f.endsWith("config.ts")
      ) {
        // Only comments and docs may mention a Google host outside endpoints.ts.
        const code = src
          .split("\n")
          .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
          .join("\n");
        expect(code, f).not.toMatch(/https?:\/\/[a-z0-9.]*googleapis\.com/);
      }
      expect(src, f).not.toMatch(/process\.env\.[A-Z_]*(GOOGLE|DRIVE)[A-Z_]*(URL|HOST|ENDPOINT)/);
    }
  });
});
