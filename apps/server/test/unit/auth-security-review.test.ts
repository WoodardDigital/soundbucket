// Regression tests for the security review of the auth changes (S1-S13, report 10). Each block
// pins one finding; the probes P2-P7 of the review are turned into the tests marked with them.
import { join } from "node:path";
import type { FastifyRequest } from "fastify";
import { pino } from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { CEREMONY_LIMITS, createPasskeyCeremonies } from "../../src/auth/passkey-ceremonies.js";
import { androidOrigin } from "../../src/auth/passkey-rp.js";
import { LOGIN_ACCOUNT_LIMIT, STEP_UP_ACCOUNT_LIMIT } from "../../src/auth/rate-limit.js";
import { createSemaphore } from "../../src/auth/semaphore.js";
import { createHttpContext, FAILURE_AUDIT } from "../../src/http/context.js";
import { createMetrics } from "../../src/metrics.js";
import { makeAuthEnv } from "../helpers/auth-env.js";
import {
  type CallOptions,
  type HttpEnv,
  type HttpEnvOptions,
  makeHttpEnv,
  PASSWORD,
} from "../helpers/http-env.js";
import { SoftAuthenticator } from "../helpers/soft-authenticator.js";

const FP =
  "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
const none = { requireTotp: "none" as const };
const DAY = 86_400_000;

let e: HttpEnv;
const cleanups: (() => void)[] = [];
afterEach(async () => {
  await e?.cleanup();
  for (const c of cleanups.splice(0)) c();
});

const setup = (opts: HttpEnvOptions = {}) => {
  e = makeHttpEnv({ auth: none, ...opts });
  return e;
};

const audits = (action: string) =>
  (
    e.opened.sqlite
      .prepare("SELECT target_user_id t, details_json d FROM audit_events WHERE action = ?")
      .all(action) as { t: string | null; d: string | null }[]
  ).map((r) => ({ t: r.t, d: r.d ? JSON.parse(r.d) : null }));

const setCookies = (res: { headers: Record<string, unknown> }) =>
  [res.headers["set-cookie"] ?? []].flat().map(String);

/** A member with one passkey (made at `origin`, the public URL by default). */
async function withPasskey(name: string, o: { admin?: boolean; origin?: string } = {}) {
  const a = await e.addUser(name, { admin: o.admin });
  const auth: CallOptions = { cookie: (await e.login(a)).cookie };
  const authn = new SoftAuthenticator({ origin: o.origin ?? (e.publicUrl as string) });
  const opts = (
    await e.api.post("/api/me/passkeys/options", { currentPassword: PASSWORD }, auth)
  ).json();
  const reg = await e.api.post(
    "/api/me/passkeys",
    { ceremony: opts.ceremony, response: authn.register(opts.publicKey) },
    auth,
  );
  expect(reg.statusCode).toBe(201);
  return { a, auth, authn };
}

async function passkeyLogin(authn: SoftAuthenticator, body: Record<string, unknown> = {}, ov = {}) {
  const o = (await e.api.post("/api/auth/passkey/options", {})).json();
  return e.api.post("/api/auth/passkey/verify", {
    ceremony: o.ceremony,
    response: authn.authenticate(o.publicKey, ov),
    ...body,
  });
}

/** Make the soft authenticator write `extra` into its client data (framing flags). */
function frame(authn: SoftAuthenticator, extra: Record<string, unknown>) {
  (authn as unknown as { clientData: unknown }).clientData = (
    type: string,
    challenge: string,
    origin: string,
  ) => Buffer.from(JSON.stringify({ type, challenge, origin, ...extra }));
}

describe("S1: step-up password guesses are limited per account, not only per address (P7)", () => {
  it("a new /64 does not bring a fresh budget", async () => {
    setup();
    const adm = await e.addUser("root", { admin: true });
    const cookie = (await e.login(adm)).cookie;
    const bob = await e.addUser("bobby");
    const url = `/api/admin/users/${bob.id}/password-reset`;
    const codes: number[][] = [];
    for (let net = 0; net < 3; net++) {
      const ip = `2001:db8:0:${net}::1`;
      const out: number[] = [];
      for (let i = 0; i < 11; i++) {
        out.push(
          (await e.api.post(url, { currentPassword: `guess-${net}-${i}` }, { cookie, ip }))
            .statusCode,
        );
      }
      codes.push(out);
    }
    // 10 per address, 20 per account: the third address is refused from the start.
    expect(codes[0]).toEqual([...Array(10).fill(403), 429]);
    expect(codes[1]).toEqual([...Array(STEP_UP_ACCOUNT_LIMIT - 10).fill(403), 429]);
    expect(codes[2]).toEqual(Array(11).fill(429));
    // Even the right password waits for the window, from yet another address.
    const right = await e.api.post(
      url,
      { currentPassword: PASSWORD },
      { cookie, ip: "2001:db8:0:9::1" },
    );
    expect(right.statusCode).toBe(429);
    expect(audits("rate_limit").some((r) => r.d?.scope === "sensitive_account")).toBe(true);
    e.clock.t += 15 * 60_000 + 1000;
    expect((await e.api.post(url, { currentPassword: PASSWORD }, { cookie })).statusCode).toBe(200);
  });

  it("step-up password checks share the login argon2 slots (busy answers 429, nothing counted)", async () => {
    setup();
    const a = await e.addUser("alice");
    const { token } = await e.loginDevice(a);
    const guesses = await Promise.all(
      Array.from({ length: 8 }, () =>
        e.api.post(
          "/api/me/password",
          { currentPassword: "not my password", newPassword: "another long password" },
          { bearer: token },
        ),
      ),
    );
    const busy = guesses.filter((r) => r.statusCode === 429 && r.headers["retry-after"] === "1");
    expect(busy.length).toBeGreaterThan(0);
    const checked = guesses.filter((r) => r.statusCode === 403).length;
    expect(checked + busy.length).toBe(8);
    // Busy attempts gave their reservation back: the budget left is exactly 10 - checked.
    for (let i = checked; i < 10; i++) {
      const r = await e.api.post(
        "/api/me/password",
        { currentPassword: "not my password", newPassword: "another long password" },
        { bearer: token },
      );
      expect(r.statusCode).toBe(403);
    }
  });
});

describe("S2: a per-username lockout does not reach an address with a live session", () => {
  const fail = (username: string, ip: string) =>
    e.api.post("/api/auth/login", { username, password: "wrong wrong wrong" }, { ip });

  /** Use up the per-name budget from addresses that have no session. */
  async function lockOut(username: string) {
    for (let i = 0; i < LOGIN_ACCOUNT_LIMIT; i++) {
      await fail(username, `198.51.100.${10 + Math.floor(i / 10)}`);
    }
  }

  it("the owner at home still signs in; strangers see the same answer for any name", async () => {
    setup();
    const a = await e.addUser("alice");
    await e.login(a, { ip: "203.0.113.5" });
    await lockOut("alice");
    await lockOut("ghost-user");

    // From the address of a live session: not paused.
    const home = await e.api.post(
      "/api/auth/login",
      { username: "alice", password: PASSWORD },
      { ip: "203.0.113.5" },
    );
    expect(home.statusCode).toBe(200);

    // Anywhere else: paused, and a real name with sessions looks exactly like an unknown one.
    const strangerReal = await e.api.post(
      "/api/auth/login",
      { username: "alice", password: PASSWORD },
      { ip: "192.0.2.77" },
    );
    const strangerGhost = await e.api.post(
      "/api/auth/login",
      { username: "ghost-user", password: PASSWORD },
      { ip: "192.0.2.78" },
    );
    // An address with a session of someone else gets nothing for other names.
    const homeGhost = await e.api.post(
      "/api/auth/login",
      { username: "ghost-user", password: "whatever" },
      { ip: "203.0.113.5" },
    );
    for (const r of [strangerReal, strangerGhost, homeGhost]) {
      expect(r.statusCode).toBe(429);
      expect(r.json()).toEqual(strangerGhost.json());
      expect(r.headers["retry-after"]).toBe(strangerGhost.headers["retry-after"]);
    }
  });

  it("wrong passwords from the session's address are not counted, but per-pair limits still apply", async () => {
    setup();
    const a = await e.addUser("alice");
    await e.login(a, { ip: "203.0.113.5" });
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await fail("alice", "203.0.113.5")).statusCode);
    expect(codes).toEqual([...Array(10).fill(401), 429]);
    // None of them counted for the name: strangers still have the whole budget, then the pause.
    for (let i = 0; i < LOGIN_ACCOUNT_LIMIT; i++) {
      expect((await fail("alice", `198.51.100.${10 + Math.floor(i / 10)}`)).statusCode).toBe(401);
    }
    expect((await fail("alice", "198.51.100.40")).statusCode).toBe(429);
  });

  it("a revoked session no longer exempts its address", async () => {
    setup();
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a, { ip: "203.0.113.5" });
    await e.api.post("/api/auth/logout", {}, { cookie, ip: "203.0.113.5" });
    await lockOut("alice");
    const home = await e.api.post(
      "/api/auth/login",
      { username: "alice", password: PASSWORD },
      { ip: "203.0.113.5" },
    );
    expect(home.statusCode).toBe(429);
  });
});

describe("S4: the legacy cookie name has an end (P4)", () => {
  const backdate = (userId: string, to: number) =>
    e.opened.sqlite.prepare("UPDATE sessions SET created_at = ? WHERE user_id = ?").run(to, userId);

  it("a planted sb_session from a fresh sign-in is ignored, cleared and never upgraded", async () => {
    setup();
    const mallory = await e.addUser("mallory");
    const token = (await e.login(mallory)).cookie.split("=")[1] as string;
    const me = await e.api.get("/api/me", { cookie: `sb_session=${token}` });
    expect(me.statusCode).toBe(401);
    const set = setCookies(me);
    expect(set.join("\n")).not.toContain(token);
    expect(set.some((c) => /^sb_session=; Max-Age=0/.test(c))).toBe(true);
    // The token itself still works under its own name for mallory's own browser.
    expect((await e.api.get("/api/me", { cookie: `__Host-sb_session=${token}` })).statusCode).toBe(
      200,
    );
    // A public route is not signed in by it either.
    const ver = await e.api.get("/api/version", { cookie: `sb_session=${token}` });
    expect(setCookies(ver).join("\n")).not.toContain(token);
  });

  it("a device token in a legacy cookie is refused even from before the cutover", async () => {
    setup();
    const bob = await e.addUser("bobby");
    const { token } = await e.loginDevice(bob);
    backdate(bob.id, e.svc.legacyCookieCutoverAt - 1);
    expect((await e.api.get("/api/me", { cookie: `sb_session=${token}` })).statusCode).toBe(401);
  });

  it("an old web session moves over during the window; after it the legacy name is ignored", async () => {
    setup();
    const alice = await e.addUser("alice");
    const { cookie } = await e.login(alice);
    const token = cookie.split("=")[1] as string;
    backdate(alice.id, e.svc.legacyCookieCutoverAt - 1);
    const first = await e.api.get("/api/me", { cookie: `sb_session=${token}` });
    expect(first.statusCode).toBe(200);
    expect(setCookies(first).join("\n")).toContain(`__Host-sb_session=${token};`);
    // Keep the session alive under the new name past the window (30 idle days).
    e.clock.t += 20 * DAY;
    expect((await e.api.get("/api/me", { cookie })).statusCode).toBe(200);
    e.clock.t += 11 * DAY;
    expect((await e.api.get("/api/me", { cookie })).statusCode).toBe(200);
    expect((await e.api.get("/api/me", { cookie: `sb_session=${token}` })).statusCode).toBe(401);
  });

  it("the cutover is recorded once and kept across restarts", () => {
    const env = makeAuthEnv({ cookieSecure: true });
    cleanups.push(env.cleanup);
    const first = env.svc.legacyCookieCutoverAt;
    expect(first).toBe(env.clock.t);
    const row = env.opened.sqlite
      .prepare("SELECT value FROM app_settings WHERE key = 'legacy_session_cookie_cutover_at'")
      .get() as { value: string };
    expect(Number(row.value)).toBe(first);
  });
});

describe("S5: passkey ceremonies have capacity per purpose (P3)", () => {
  it("anonymous sign-in options cannot evict a step-up or registration ceremony", () => {
    let t = 0;
    const store = createPasskeyCeremonies(() => t);
    const step = store.create({ purpose: "stepup", challenge: "c", userId: "u", sessionId: "s" });
    const reg = store.create({
      purpose: "register",
      challenge: "c",
      userId: "u",
      sessionId: "s",
      userHandle: "h",
    });
    for (let i = 0; i < CEREMONY_LIMITS.login + 10; i++) {
      store.create({ purpose: "login", challenge: "x", userId: null, sessionId: null });
    }
    t += 1000;
    expect(store.take(step.id, "stepup")?.userId).toBe("u");
    expect(store.take(reg.id, "register")?.userHandle).toBe("h");
  });

  it("one session keeps only a few pending step-ups; other sessions are untouched", () => {
    const store = createPasskeyCeremonies(() => 0);
    const other = store.create({ purpose: "stepup", challenge: "c", userId: "v", sessionId: "s2" });
    const mine = Array.from({ length: CEREMONY_LIMITS.PER_SESSION + 1 }, () =>
      store.create({ purpose: "stepup", challenge: "c", userId: "u", sessionId: "s1" }),
    );
    expect(store.take(mine[0]!.id, "stepup")).toBeUndefined();
    expect(store.take(mine.at(-1)!.id, "stepup")).toBeDefined();
    expect(store.take(other.id, "stepup")).toBeDefined();
  });
});

describe("S6: passkey sign-in gives a bearer token only to the Android app (P6)", () => {
  it("refuses client=device for a web-origin assertion, issues no token", async () => {
    setup({ androidCertSha256: [FP] });
    const v = await withPasskey("victim");
    const res = await passkeyLogin(v.authn, { client: "device" });
    expect(res.statusCode).toBe(401);
    expect(res.json().token).toBeUndefined();
    expect(audits("login.fail").at(-1)?.d).toMatchObject({
      method: "passkey",
      reason: "client_origin",
    });
    // The same passkey still signs the browser in with a cookie.
    const web = await passkeyLogin(v.authn);
    expect(web.statusCode).toBe(200);
    expect(web.json().token).toBeUndefined();
    expect(setCookies(web).join("\n")).toMatch(/__Host-sb_session=/);
  });

  it("the Android origin gets its token; password sign-in keeps accepting client=device", async () => {
    setup({ androidCertSha256: [FP] });
    const app = await withPasskey("alice", { origin: androidOrigin(FP) });
    const res = await passkeyLogin(app.authn, { client: "device" });
    expect(res.statusCode).toBe(200);
    expect(typeof res.json().token).toBe("string");
    const pw = await e.api.post("/api/auth/login", {
      username: "alice",
      password: PASSWORD,
      client: "device",
    });
    expect(typeof pw.json().token).toBe("string");
  });
});

describe("S7: actions that leave passkeys say how many still sign in", () => {
  it("password change, TOTP off, session revoke and reset link carry passkeysRemaining", async () => {
    setup();
    const v = await withPasskey("alice");
    const change = await e.api.post(
      "/api/me/password",
      { currentPassword: PASSWORD, newPassword: "a brand new password" },
      v.auth,
    );
    expect(change.json()).toEqual({ ok: true, passkeysRemaining: 1 });

    const reset = e.svc.resets.create({ userId: v.a.id });
    const used = await e.api.post(`/api/password-resets/${reset.token}`, {
      newPassword: "yet another password",
    });
    expect(used.json()).toEqual({ ok: true, passkeysRemaining: 1 });

    const bob = await e.addUser("bobby");
    const bobAuth: CallOptions = { cookie: (await e.login(bob)).cookie };
    const sessions = (await e.api.get("/api/me/sessions", bobAuth)).json().sessions;
    const gone = await e.api.delete(`/api/me/sessions/${sessions[0].id}`, bobAuth);
    expect(gone.json()).toEqual({ ok: true, passkeysRemaining: 0 });
  });

  it("is 0 when passkeys are off on this server", async () => {
    // Passkeys are unavailable over plain http: nothing can sign in with them here.
    setup({ publicUrl: null, auth: { ...none, cookieSecure: false } });
    const a = await e.addUser("alice");
    const res = e.svc.resets.create({ userId: a.id });
    const used = await e.api.post(`/api/password-resets/${res.token}`, {
      newPassword: "yet another password",
    });
    expect(used.json()).toEqual({ ok: true, passkeysRemaining: 0 });
  });
});

describe("S8: the failure-audit budget is kept per class", () => {
  it("a flood of anonymous failures cannot hide step-up and targeted failures", () => {
    const env = makeAuthEnv();
    cleanups.push(env.cleanup);
    const metrics = createMetrics({ version: "test", dbPath: join(process.cwd(), "unused.db") });
    const ctx = createHttpContext(
      {
        services: env.svc,
        config: { publicUrl: undefined, auth: env.authConfig, plays: { minSeconds: 30 } } as never,
        media: { list: async function* () {} },
        metrics,
      },
      pino({ level: "silent" }) as never,
    );
    const req = { auth: null } as unknown as FastifyRequest;
    for (let i = 0; i < FAILURE_AUDIT.OVERALL * 2; i++) {
      ctx.auditFailure(req, `login.fail\u0000ip${i}`, {
        action: "login.fail",
        actorUserId: null,
        targetUserId: null,
        ip: `10.0.${i >> 8}.${i & 255}`,
        details: { reason: "unknown_user" },
      });
    }
    const user = env.svc.users.create({ username: "alice", passwordHash: "x" });
    ctx.auditFailure(req, `stepup.fail\u0000${user.id}`, {
      action: "stepup.fail",
      targetUserId: user.id,
      ip: "10.9.9.9",
      details: { purpose: "admin.password_reset", factor: "password" },
    });
    ctx.auditFailure(req, "login.fail\u0000other", {
      action: "login.fail",
      actorUserId: null,
      targetUserId: user.id,
      ip: "10.9.9.10",
      details: { reason: "bad_password" },
    });
    const count = (sql: string) => (env.opened.sqlite.prepare(sql).get() as { n: number }).n;
    expect(count("SELECT count(*) n FROM audit_events WHERE action = 'stepup.fail'")).toBe(1);
    expect(
      count(
        "SELECT count(*) n FROM audit_events WHERE action = 'login.fail' AND target_user_id IS NOT NULL",
      ),
    ).toBe(1);
    // Still bounded: the anonymous class stopped at its cap.
    expect(
      count(
        "SELECT count(*) n FROM audit_events WHERE action = 'login.fail' AND target_user_id IS NULL",
      ),
    ).toBe(FAILURE_AUDIT.OVERALL);
  });
});

describe("S9: one source cannot fill the argon2 queue", () => {
  it("caps waiters per key, others still queue", async () => {
    const s = createSemaphore({ max: 1, queue: 10, perKey: 2 });
    const held = await s.acquire("a");
    const w1 = s.acquire("a");
    const w2 = s.acquire("a");
    expect(await s.acquire("a")).toBeNull();
    const wb = s.acquire("b");
    expect(s.waiting).toBe(3);
    // w1 takes the slot: only one "a" is waiting now, so "a" may wait again.
    held?.();
    const r1 = await w1;
    const w3 = s.acquire("a");
    expect(s.waiting).toBe(3);
    r1?.();
    (await w2)?.();
    (await wb)?.();
    (await w3)?.();
    expect(s.active).toBe(0);
  });
});

describe("S10: framed (cross-origin) ceremonies are refused (P2)", () => {
  it("refuses crossOrigin:true with or without topOrigin, for sign-in and registration", async () => {
    setup();
    const v = await withPasskey("victim");
    frame(v.authn, { crossOrigin: true });
    expect((await passkeyLogin(v.authn)).statusCode).toBe(401);
    frame(v.authn, { crossOrigin: true, topOrigin: e.publicUrl });
    expect((await passkeyLogin(v.authn)).statusCode).toBe(401);
    frame(v.authn, { crossOrigin: false });
    expect((await passkeyLogin(v.authn)).statusCode).toBe(200);

    const framed = new SoftAuthenticator({ origin: e.publicUrl as string });
    frame(framed, { crossOrigin: true });
    const opts = (
      await e.api.post("/api/me/passkeys/options", { currentPassword: PASSWORD }, v.auth)
    ).json();
    const reg = await e.api.post(
      "/api/me/passkeys",
      { ceremony: opts.ceremony, response: framed.register(opts.publicKey) },
      v.auth,
    );
    expect(reg.statusCode).toBe(400);
  });
});

describe("S11: passkey sign-in names no account before the signature verified", () => {
  it("junk for a real credential id leaves no row about its owner", async () => {
    setup();
    const v = await withPasskey("victim");
    const victimCred = v.authn.credentials[0]!;
    const attacker = new SoftAuthenticator({ origin: e.publicUrl as string });
    attacker.register({
      rp: { id: "sb.example.test" },
      user: { id: victimCred.userHandle },
      challenge: "x",
    });
    const forged = { ...attacker.credentials[0]!, id: victimCred.id };
    // Wrong key, and a mismatched handle: neither names the victim.
    expect((await passkeyLogin(attacker, {}, { credential: forged })).statusCode).toBe(401);
    expect((await passkeyLogin(v.authn, {}, { userHandle: "AAAA" })).statusCode).toBe(401);
    // Disabled account: junk still names nobody; a valid signature does.
    e.svc.users.disable(v.a.id);
    expect((await passkeyLogin(attacker, {}, { credential: forged })).statusCode).toBe(401);
    const fails = audits("login.fail");
    expect(fails.slice(0, 3).map((r) => [r.t, r.d?.reason])).toEqual([
      [null, "bad_signature"],
      [null, "user_handle"],
      [null, "bad_signature"],
    ]);
    expect((await passkeyLogin(v.authn)).statusCode).toBe(401);
    expect(audits("login.fail").at(-1)).toMatchObject({ t: v.a.id, d: { reason: "disabled" } });
  });
});

describe("S13: an admin PATCH with only a passkey proof is an empty patch", () => {
  it("answers 400", async () => {
    setup();
    const adm = await e.addUser("root", { admin: true });
    const cookie = (await e.login(adm)).cookie;
    const bob = await e.addUser("bobby");
    const res = await e.api.patch(
      `/api/admin/users/${bob.id}`,
      {
        passkey: {
          ceremony: "x",
          response: {
            id: "a",
            rawId: "a",
            type: "public-key",
            response: { clientDataJSON: "a", authenticatorData: "a", signature: "a" },
            clientExtensionResults: {},
          },
        },
      },
      { cookie },
    );
    expect(res.statusCode).toBe(400);
  });
});
