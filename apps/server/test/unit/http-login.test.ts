import { MeResponse } from "@soundbucket/api";
import { afterEach, describe, expect, it } from "vitest";
import { DUMMY_HASH } from "../../src/auth/password.js";
import { type HttpEnv, makeHttpEnv, PASSWORD, PUBLIC_URL, timed } from "../helpers/http-env.js";

let e: HttpEnv;
afterEach(async () => {
  await e?.cleanup();
});

const noneTotp = { requireTotp: "none" as const };

describe("first-run setup", () => {
  it("creates the first admin with the token, logs in, and refuses once a user exists", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    const token = e.svc.setup.issueToken() as string;

    const wrong = await e.api.post("/api/setup", {
      token: "nope",
      username: "owner",
      password: PASSWORD,
    });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().error.code).toBe("invalid_setup_token");

    const weak = await e.api.post("/api/setup", { token, username: "owner", password: "short" });
    expect(weak.statusCode).toBe(400);

    const ok = await e.api.post("/api/setup", { token, username: "Owner", password: PASSWORD });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().user).toMatchObject({ username: "owner", isAdmin: true });
    expect(ok.json().token).toBeUndefined();
    const cookie = e.cookieOf(ok);
    expect((await e.api.get("/api/me", { cookie })).json().isAdmin).toBe(true);

    // single use, and 409 once any user exists (even with a valid-looking token)
    const again = await e.api.post("/api/setup", { token, username: "other", password: PASSWORD });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe("setup_complete");
    expect(e.auditActions()).toContain("setup");
  });

  it("a new token is issued at every start and replaces the old one", () => {
    e = makeHttpEnv();
    const t1 = e.svc.setup.issueToken() as string;
    const t2 = e.svc.setup.issueToken() as string;
    expect(t2).not.toBe(t1);
    expect(e.svc.setup.verifyToken(t1)).toBe(false);
    expect(e.svc.setup.verifyToken(t2)).toBe(true);
  });

  it("the setup endpoint shares the per-IP public rate limit", async () => {
    e = makeHttpEnv();
    e.svc.setup.issueToken();
    let last = 0;
    for (let i = 0; i < 25; i++) {
      const r = await e.api.post("/api/setup", {
        token: "bad",
        username: "owner",
        password: PASSWORD,
      });
      last = r.statusCode;
      if (last === 429) {
        expect(r.headers["retry-after"]).toBeDefined();
        break;
      }
    }
    expect(last).toBe(429);
  });
});

describe("login", () => {
  it("web login sets a hardened cookie and never puts the token in the body", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    const a = await e.addUser("alice");
    const { res, cookie } = await e.login(a);
    const setCookie = String(res.headers["set-cookie"]);
    // Over https the prefixed name; the legacy name is cleared in the same answer.
    expect(setCookie).toMatch(/^__Host-sb_session=[A-Za-z0-9_-]{43};/);
    expect(setCookie).toMatch(/(^|,)sb_session=; Max-Age=0/);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Secure"); // public URL is https
    expect(setCookie).toContain(`Max-Age=${30 * 86400}`);
    const token = cookie.split("=")[1] as string;
    expect(res.body).not.toContain(token);
    expect(res.json()).toMatchObject({ user: { username: "alice" }, mfaSetupRequired: false });
    expect(res.json().token).toBeUndefined();
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("omits Secure when SB_PUBLIC_URL is plain http / unset", async () => {
    e = makeHttpEnv({ auth: { requireTotp: "none", cookieSecure: false }, publicUrl: null });
    const a = await e.addUser("alice");
    const { res } = await e.login(a);
    expect(String(res.headers["set-cookie"])).not.toContain("Secure");
    // `__Host-` needs Secure, so plain http keeps the old name.
    expect(String(res.headers["set-cookie"])).toMatch(/^sb_session=[A-Za-z0-9_-]{43};/);
  });

  it("device login returns the bearer token in the body and no cookie", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    const a = await e.addUser("alice");
    const { res, token } = await e.loginDevice(a);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const me = await e.api.get("/api/me", { bearer: token });
    expect(me.statusCode).toBe(200);
    // SB_PLAY_MIN_SECONDS, so the native client does not report plays the server would refuse.
    expect(MeResponse.parse(me.json()).playMinSeconds).toBe(30);
    const sessions = (await e.api.get("/api/me/sessions", { bearer: token })).json().sessions;
    expect(sessions[0]).toMatchObject({ kind: "device", deviceName: "test phone", current: true });
  });

  it("every login creates a new session (no fixation)", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    const a = await e.addUser("alice");
    const first = await e.login(a);
    const second = await e.login(a, { cookie: first.cookie });
    expect(second.cookie).not.toBe(first.cookie);
  });

  it("unknown, disabled and wrong-password logins are indistinguishable", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    const a = await e.addUser("alice");
    const b = await e.addUser("bob");
    e.svc.users.disable(b.id);
    const attempts = [
      { username: "alice", password: "wrong wrong wrong" },
      { username: "nobody", password: PASSWORD },
      { username: "bob", password: PASSWORD }, // correct password, disabled
    ];
    const results = [];
    for (const [i, body] of attempts.entries()) {
      results.push(await e.api.post("/api/auth/login", body, { ip: `10.1.0.${i + 1}` }));
    }
    for (const r of results) {
      expect(r.statusCode).toBe(401);
      expect(r.headers["set-cookie"]).toBeUndefined();
    }
    expect(new Set(results.map((r) => r.body)).size).toBe(1);
    expect(results[0]?.json().error).toEqual({
      code: "invalid_credentials",
      message: "invalid credentials",
    });
    expect(a.id).toBeTruthy();
  });

  it("response timing does not reveal whether the user exists (generous bound)", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    await e.addUser("alice");
    const sample = async (username: string) => {
      const times: number[] = [];
      for (let i = 0; i < 6; i++) {
        times.push(
          await timed(() =>
            e.api.post(
              "/api/auth/login",
              { username, password: "wrong wrong wrong" },
              { ip: `10.2.${username.length}.${i + 1}` },
            ),
          ),
        );
      }
      return times.sort((x, y) => x - y)[Math.floor(times.length / 2)] as number;
    };
    await sample("warmup-user"); // JIT / argon2 warm-up
    const known = await sample("alice");
    const unknown = await sample("nobody-here");
    // Skipping the argon2 verification would make the unknown path ~20x faster.
    expect(unknown / known).toBeGreaterThan(0.4);
    expect(unknown / known).toBeLessThan(2.5);
    expect(DUMMY_HASH).toContain("argon2id");
  });

  it("validates input and uses the standard error format", async () => {
    e = makeHttpEnv();
    const bad = await e.api.post("/api/auth/login", { username: "a" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe("invalid_request");
    const notFound = await e.api.get("/api/nothing-here");
    expect(notFound.statusCode).toBe(404);
    expect(notFound.json()).toEqual({ error: { code: "not_found", message: "not found" } });
    expect(notFound.headers["cache-control"]).toBe("no-store");
    const unauth = await e.api.get("/api/me");
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().error.code).toBe("unauthorized");
  });

  it("logout revokes the session and clears the cookie", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    const out = await e.api.post("/api/auth/logout", {}, { cookie });
    expect(out.statusCode).toBe(200);
    expect(String(out.headers["set-cookie"])).toContain("Max-Age=0");
    expect((await e.api.get("/api/me", { cookie })).statusCode).toBe(401);
    expect(e.auditActions()).toContain("logout");
  });

  it("counts login outcomes in metrics and audits success and failure", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    const a = await e.addUser("alice");
    await e.api.post("/api/auth/login", { username: "alice", password: "wrong wrong wrong" });
    await e.login(a);
    const text = await e.metrics.registry.metrics();
    expect(text).toContain('sb_auth_logins_total{outcome="ok"} 1');
    expect(text).toContain('sb_auth_logins_total{outcome="invalid_credentials"} 1');
    expect(e.auditActions()).toEqual(["login.fail", "login.ok"]);
  });
});

describe("login with TOTP", () => {
  async function enrolled() {
    e = makeHttpEnv({ auth: noneTotp });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    const totp = await e.enrolTotp({ cookie });
    return { a, ...totp };
  }

  it("requires the code, accepts it once, and completes the login", async () => {
    const { a, secret } = await enrolled();
    e.clock.t += 60_000; // past the step used at enrolment
    const step1 = await e.api.post("/api/auth/login", {
      username: a.username,
      password: a.password,
    });
    expect(step1.statusCode).toBe(200);
    expect(step1.json().mfaRequired).toBe(true);
    expect(step1.headers["set-cookie"]).toBeUndefined();
    const challenge = step1.json().challenge as string;

    const done = await e.api.post("/api/auth/login/mfa", { challenge, code: e.totpNow(secret) });
    expect(done.statusCode).toBe(200);
    expect(done.headers["set-cookie"]).toBeDefined();
    expect(done.json().token).toBeUndefined();

    // the challenge is spent; the same code cannot be replayed on a new challenge
    const again = await e.api.post("/api/auth/login/mfa", { challenge, code: e.totpNow(secret) });
    expect(again.statusCode).toBe(401);
    const second = (
      await e.api.post("/api/auth/login", { username: a.username, password: a.password })
    ).json().challenge;
    const replay = await e.api.post("/api/auth/login/mfa", {
      challenge: second,
      code: e.totpNow(secret),
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.code).toBe("invalid_code");
    expect(e.auditActions()).toEqual(expect.arrayContaining(["mfa.ok", "mfa.fail"]));
  });

  it("a device completes the MFA step with a bearer token in the body", async () => {
    const { a, secret } = await enrolled();
    e.clock.t += 60_000;
    const c = (
      await e.api.post("/api/auth/login", {
        username: a.username,
        password: a.password,
        client: "device",
      })
    ).json().challenge;
    const done = await e.api.post("/api/auth/login/mfa", { challenge: c, code: e.totpNow(secret) });
    expect(done.json().token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(done.headers["set-cookie"]).toBeUndefined();
  });

  it("the challenge expires after 5 minutes", async () => {
    const { a, secret } = await enrolled();
    e.clock.t += 60_000;
    const c = (
      await e.api.post("/api/auth/login", { username: a.username, password: a.password })
    ).json().challenge;
    e.clock.t += 5 * 60_000 + 1000;
    const r = await e.api.post("/api/auth/login/mfa", { challenge: c, code: e.totpNow(secret) });
    expect(r.statusCode).toBe(401);
    expect(r.json().error.code).toBe("invalid_challenge");
  });

  it("a pending challenge dies with the password it proved (reset or change)", async () => {
    const { a, secret } = await enrolled();
    e.clock.t += 60_000;
    const login = async () =>
      (await e.api.post("/api/auth/login", { username: a.username, password: a.password })).json()
        .challenge as string;
    // admin-initiated reset while an attacker holds a challenge for the old password
    const stale = await login();
    const { token } = e.svc.resets.create({ userId: a.id });
    expect(
      (await e.api.post(`/api/password-resets/${token}`, { newPassword: "brand new password" }))
        .statusCode,
    ).toBe(200);
    const r = await e.api.post("/api/auth/login/mfa", {
      challenge: stale,
      code: e.totpNow(secret),
    });
    expect(r.statusCode).toBe(401);
    expect(r.json().error.code).toBe("invalid_challenge");
  });

  it("allows 5 attempts per challenge, then even the right code is refused", async () => {
    const { a, secret } = await enrolled();
    e.clock.t += 60_000;
    const c = (
      await e.api.post("/api/auth/login", { username: a.username, password: a.password })
    ).json().challenge;
    for (let i = 0; i < 5; i++) {
      const r = await e.api.post("/api/auth/login/mfa", { challenge: c, code: "000000" });
      expect(r.statusCode).toBe(401);
    }
    const r = await e.api.post("/api/auth/login/mfa", { challenge: c, code: e.totpNow(secret) });
    expect(r.statusCode).toBe(401);
    expect(r.json().error.code).toBe("invalid_challenge");
  });

  it("recovery codes work exactly once", async () => {
    const { a, recoveryCodes } = await enrolled();
    const start = async () =>
      (await e.api.post("/api/auth/login", { username: a.username, password: a.password })).json()
        .challenge as string;
    const code = recoveryCodes[0] as string;
    const ok = await e.api.post("/api/auth/login/mfa", {
      challenge: await start(),
      recoveryCode: code,
    });
    expect(ok.statusCode).toBe(200);
    const reuse = await e.api.post("/api/auth/login/mfa", {
      challenge: await start(),
      recoveryCode: code,
    });
    expect(reuse.statusCode).toBe(401);
    expect(e.auditActions()).toContain("recovery.use");
  });

  it("requires exactly one of code / recoveryCode", async () => {
    const { a } = await enrolled();
    const c = (
      await e.api.post("/api/auth/login", { username: a.username, password: a.password })
    ).json().challenge;
    expect((await e.api.post("/api/auth/login/mfa", { challenge: c })).statusCode).toBe(400);
    expect(
      (await e.api.post("/api/auth/login/mfa", { challenge: c, code: "1", recoveryCode: "2" }))
        .statusCode,
    ).toBe(400);
  });

  it("a wrong SB_SECRET_KEY fails the login cleanly with a clear log line", async () => {
    const { a } = await enrolled();
    // Same database, services built with a different key (as after restoring with the wrong one).
    const { createAuthServices } = await import("../../src/auth/services.js");
    const { buildServer } = await import("../../src/http/server.js");
    const { createMetrics } = await import("../../src/metrics.js");
    const { pino } = await import("pino");
    const lines: string[] = [];
    const logger = pino({ level: "info" }, { write: (l: string) => void lines.push(l) });
    const svc2 = createAuthServices({
      db: e.opened.db,
      now: () => e.clock.t,
      config: { secretKey: "a-completely-different-key-0123456789abcdef", auth: e.authConfig },
    });
    const metrics = createMetrics({ version: "t", dbPath: "x" });
    const app2 = buildServer({
      logger,
      metrics,
      version: "t",
      readiness: async () => ({ status: "ok", checks: {} as never }),
      auth: {
        services: svc2,
        config: { publicUrl: PUBLIC_URL, auth: e.authConfig, plays: { minSeconds: 30 } },
        media: { list: async function* () {} },
        metrics,
      },
    });
    e.clock.t += 60_000;
    const login = await app2.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: a.username, password: a.password },
    });
    expect(login.statusCode).toBe(200);
    const res = await app2.inject({
      method: "POST",
      url: "/api/auth/login/mfa",
      payload: { challenge: login.json().challenge, code: "123456" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("invalid_code");
    expect(lines.join("\n")).toContain(
      "TOTP secret cannot be decrypted — SB_SECRET_KEY differs from the one used when it was enrolled",
    );
    await app2.close();
  });
});

describe("rate limits", () => {
  it("10 failures per (ip, username): the 11th attempt is 429 with Retry-After and an audit event", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    const a = await e.addUser("alice");
    for (let i = 0; i < 10; i++) {
      const r = await e.api.post("/api/auth/login", {
        username: "alice",
        password: "wrong wrong wrong",
      });
      expect(r.statusCode).toBe(401);
    }
    // even the right password is refused now
    const blocked = await e.api.post("/api/auth/login", {
      username: "ALICE",
      password: a.password,
    });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(blocked.json().error.code).toBe("rate_limited");
    expect(e.auditActions()).toContain("rate_limit");
    // another user from the same IP is not blocked by the pair bucket
    await e.addUser("bobby");
    const other = await e.api.post("/api/auth/login", {
      username: "bobby",
      password: "wrong wrong wrong",
    });
    expect(other.statusCode).toBe(401);
    // the window passes
    e.clock.t += 15 * 60_000 + 1000;
    expect(
      (await e.api.post("/api/auth/login", { username: "alice", password: a.password })).statusCode,
    ).toBe(200);
    const text = await e.metrics.registry.metrics();
    expect(text).toContain('sb_auth_rate_limited_total{scope="login_pair"} 1');
  });

  it("parallel guesses cannot overshoot the limits while argon2 is running", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    const a = await e.addUser("alice");
    const burst = await Promise.all(
      Array.from({ length: 30 }, () =>
        e.api.post("/api/auth/login", { username: "alice", password: "wrong wrong wrong" }),
      ),
    );
    // One source holds at most 2 slots and 2 waiters (S9): the rest are busy or over the limit.
    const checked = burst.filter((r) => r.statusCode === 401).length;
    expect(checked).toBeGreaterThan(0);
    expect(checked).toBeLessThanOrEqual(10);
    expect(burst.filter((r) => r.statusCode === 429)).toHaveLength(30 - checked);

    // per-IP bucket: 60 guesses at distinct usernames in parallel batches that fit the per-source
    // queue; at most 50 get a verification
    const wide: Awaited<ReturnType<typeof e.api.post>>[] = [];
    for (let b = 0; b < 15; b++) {
      wide.push(
        ...(await Promise.all(
          Array.from({ length: 4 }, (_, i) =>
            e.api.post(
              "/api/auth/login",
              { username: `user${b * 4 + i}`, password: "wrong wrong wrong" },
              { ip: "198.51.100.20" },
            ),
          ),
        )),
      );
    }
    expect(wide.filter((r) => r.statusCode === 401)).toHaveLength(50);

    // successful logins do not use up the per-IP failure budget
    e.clock.t += 15 * 60_000 + 1000;
    for (let i = 0; i < 52; i++) {
      const ok = await e.api.post(
        "/api/auth/login",
        { username: "alice", password: a.password },
        { ip: "198.51.100.30" },
      );
      expect(ok.statusCode).toBe(200);
    }
  }, 30_000);

  it("50 failures per ip across usernames", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    for (let i = 0; i < 50; i++) {
      const r = await e.api.post("/api/auth/login", {
        username: `user${i}`,
        password: "wrong wrong wrong",
      });
      expect(r.statusCode).toBe(401);
    }
    const r = await e.api.post("/api/auth/login", {
      username: "fresh-name",
      password: "wrong wrong wrong",
    });
    expect(r.statusCode).toBe(429);
    expect(r.headers["retry-after"]).toBeDefined();
    // another IP is unaffected
    const other = await e.api.post(
      "/api/auth/login",
      { username: "fresh-name", password: "wrong wrong wrong" },
      { ip: "198.51.100.7" },
    );
    expect(other.statusCode).toBe(401);
  });

  it("a spoofed CF-Connecting-IP from an untrusted peer does not dodge the limit", async () => {
    e = makeHttpEnv({
      auth: noneTotp,
      trustedProxies: ["10.0.0.0/8"],
      clientIpHeader: "cf-connecting-ip",
    });
    await e.addUser("alice");
    for (let i = 0; i < 10; i++) {
      const r = await e.api.post(
        "/api/auth/login",
        { username: "alice", password: "wrong wrong wrong" },
        { ip: "203.0.113.9", headers: { "cf-connecting-ip": `192.0.2.${i + 1}` } },
      );
      expect(r.statusCode).toBe(401);
    }
    const r = await e.api.post(
      "/api/auth/login",
      { username: "alice", password: "wrong wrong wrong" },
      { ip: "203.0.113.9", headers: { "cf-connecting-ip": "192.0.2.200" } },
    );
    expect(r.statusCode).toBe(429);
  });

  it("the header IS honoured from a trusted proxy (different clients, separate buckets)", async () => {
    e = makeHttpEnv({
      auth: noneTotp,
      trustedProxies: ["10.0.0.0/8"],
      clientIpHeader: "cf-connecting-ip",
    });
    await e.addUser("alice");
    for (let i = 0; i < 10; i++) {
      await e.api.post(
        "/api/auth/login",
        { username: "alice", password: "wrong wrong wrong" },
        { ip: "10.0.0.2", headers: { "cf-connecting-ip": "192.0.2.1" } },
      );
    }
    const blocked = await e.api.post(
      "/api/auth/login",
      { username: "alice", password: "wrong wrong wrong" },
      { ip: "10.0.0.2", headers: { "cf-connecting-ip": "192.0.2.1" } },
    );
    expect(blocked.statusCode).toBe(429);
    const otherClient = await e.api.post(
      "/api/auth/login",
      { username: "alice", password: "wrong wrong wrong" },
      { ip: "10.0.0.2", headers: { "cf-connecting-ip": "192.0.2.2" } },
    );
    expect(otherClient.statusCode).toBe(401);
  });

  it("refusals are all counted but the audit log is throttled per scope and IP", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    await e.addUser("alice");
    for (let i = 0; i < 10; i++) {
      await e.api.post("/api/auth/login", { username: "alice", password: "wrong wrong wrong" });
    }
    for (let i = 0; i < 5; i++) {
      expect(
        (await e.api.post("/api/auth/login", { username: "alice", password: "x" })).statusCode,
      ).toBe(429);
    }
    expect(e.auditActions().filter((a) => a === "rate_limit")).toHaveLength(1);
    const text = await e.metrics.registry.metrics();
    expect(text).toContain('sb_auth_rate_limited_total{scope="login_pair"} 5');
    e.clock.t += 61_000;
    await e.api.post("/api/auth/login", { username: "alice", password: "x" });
    expect(e.auditActions().filter((a) => a === "rate_limit")).toHaveLength(2);
  });

  it("MFA attempts count against the per-IP bucket too", async () => {
    e = makeHttpEnv({ auth: noneTotp });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    await e.enrolTotp({ cookie });
    e.clock.t += 60_000;
    // 5 attempts per challenge: use a fresh challenge each time so the per-IP bucket is what trips
    for (let i = 0; i < 50; i++) {
      const c = (
        await e.api.post(
          "/api/auth/login",
          { username: "alice", password: a.password },
          { ip: `172.16.${i}.1` },
        )
      ).json().challenge;
      await e.api.post(
        "/api/auth/login/mfa",
        { challenge: c, code: "000000" },
        { ip: "192.0.2.50" },
      );
    }
    const c = (
      await e.api.post(
        "/api/auth/login",
        { username: "alice", password: a.password },
        { ip: "172.16.99.1" },
      )
    ).json().challenge;
    const r = await e.api.post(
      "/api/auth/login/mfa",
      { challenge: c, code: "000000" },
      { ip: "192.0.2.50" },
    );
    expect(r.statusCode).toBe(429);
  });
});
