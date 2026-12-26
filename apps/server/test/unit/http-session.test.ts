import { afterEach, describe, expect, it } from "vitest";
import { DAY } from "../helpers/auth-env.js";
import { type HttpEnv, makeHttpEnv, PASSWORD, PUBLIC_URL } from "../helpers/http-env.js";

let e: HttpEnv;
afterEach(async () => {
  await e?.cleanup();
});

const none = { requireTotp: "none" as const };

describe("session resolution", () => {
  it("expires by idle time, slides with activity, and ends at the absolute limit", async () => {
    e = makeHttpEnv({ auth: { ...none, sessionIdleDays: 2, sessionMaxDays: 5 } });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    // active every day: the idle window keeps sliding
    for (let d = 0; d < 4; d++) {
      e.clock.t += DAY;
      expect((await e.api.get("/api/me", { cookie })).statusCode).toBe(200);
    }
    // 5 days after login: the absolute limit wins even though the session was just active
    e.clock.t += DAY + 1000;
    expect((await e.api.get("/api/me", { cookie })).statusCode).toBe(401);

    const second = await e.login(a);
    e.clock.t += 2 * DAY + 1000; // idle
    expect((await e.api.get("/api/me", { cookie: second.cookie })).statusCode).toBe(401);
  });

  it("slides at most once a minute and refreshes the cookie Max-Age when it does", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a, { ip: "192.0.2.1" });
    const row = () =>
      e.opened.sqlite.prepare("SELECT last_seen_at, ip FROM sessions").get() as {
        last_seen_at: number;
        ip: string;
      };
    const t0 = row().last_seen_at;
    e.clock.t += 30_000;
    const quick = await e.api.get("/api/me", { cookie, ip: "192.0.2.2" });
    expect(row().last_seen_at).toBe(t0); // throttled
    expect(quick.headers["set-cookie"]).toBeUndefined();
    e.clock.t += 31_000;
    const slid = await e.api.get("/api/me", { cookie, ip: "192.0.2.3" });
    expect(row()).toEqual({ last_seen_at: t0 + 61_000, ip: "192.0.2.3" });
    expect(String(slid.headers["set-cookie"])).toContain(`Max-Age=${30 * 86400}`);
  });

  it("a disabled user loses access immediately", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    e.svc.users.disable(a.id);
    expect((await e.api.get("/api/me", { cookie })).statusCode).toBe(401);
  });

  it("bearer wins over the cookie when both are sent", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const b = await e.addUser("bobby");
    const { cookie } = await e.login(a);
    const { token } = await e.loginDevice(b);
    const me = await e.api.get("/api/me", { cookie, bearer: token });
    expect(me.json().username).toBe("bobby");
    // a bad bearer is not rescued by a good cookie
    const bad = await e.api.get("/api/me", { cookie, bearer: "garbage" });
    expect(bad.statusCode).toBe(401);
  });

  it("changing the password revokes every other session but keeps this one", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const one = await e.login(a);
    const two = await e.login(a);
    const dev = await e.loginDevice(a);
    const wrong = await e.api.post(
      "/api/me/password",
      { currentPassword: "not my password", newPassword: "another long password" },
      { cookie: one.cookie },
    );
    expect(wrong.statusCode).toBe(403);
    const ok = await e.api.post(
      "/api/me/password",
      { currentPassword: PASSWORD, newPassword: "another long password" },
      { cookie: one.cookie },
    );
    expect(ok.statusCode).toBe(200);
    expect((await e.api.get("/api/me", { cookie: one.cookie })).statusCode).toBe(200);
    expect((await e.api.get("/api/me", { cookie: two.cookie })).statusCode).toBe(401);
    expect((await e.api.get("/api/me", { bearer: dev.token })).statusCode).toBe(401);
    // the new password works, the old one does not
    expect(
      (await e.api.post("/api/auth/login", { username: "alice", password: PASSWORD })).statusCode,
    ).toBe(401);
    expect(
      (
        await e.api.post("/api/auth/login", {
          username: "alice",
          password: "another long password",
        })
      ).statusCode,
    ).toBe(200);
    expect(e.auditActions()).toContain("password.change");
  });

  it("parallel wrong current-password guesses from a stolen session are all counted", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const { token } = await e.loginDevice(a);
    const guesses = await Promise.all(
      Array.from({ length: 20 }, () =>
        e.api.post(
          "/api/me/password",
          { currentPassword: "not my password", newPassword: "another long password" },
          { bearer: token },
        ),
      ),
    );
    // At most the budget is checked; the rest are refused, as over the limit or (one source may
    // hold only a few argon2 slots and waiters) as busy.
    const checked = guesses.filter((r) => r.statusCode === 403).length;
    expect(checked).toBeGreaterThan(0);
    expect(checked).toBeLessThanOrEqual(10);
    expect(guesses.filter((r) => r.statusCode === 429)).toHaveLength(20 - checked);
    // Busy refusals gave their reservations back: the rest of the budget is still there.
    for (let i = checked; i < 10; i++) {
      const r = await e.api.post(
        "/api/me/password",
        { currentPassword: "not my password", newPassword: "another long password" },
        { bearer: token },
      );
      expect(r.statusCode).toBe(403);
    }
    const over = await e.api.post(
      "/api/me/password",
      { currentPassword: "not my password", newPassword: "another long password" },
      { bearer: token },
    );
    expect(over.statusCode).toBe(429);
  });

  it("lists own sessions and refuses to see or revoke anyone else's", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const b = await e.addUser("bobby");
    const alice1 = await e.login(a);
    const alice2 = await e.login(a);
    const bob = await e.login(b);

    const list = (await e.api.get("/api/me/sessions", { cookie: alice1.cookie })).json().sessions;
    expect(list).toHaveLength(2);
    expect(list.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
    expect(JSON.stringify(list)).not.toMatch(/token/i);
    const bobSession = (await e.api.get("/api/me/sessions", { cookie: bob.cookie })).json()
      .sessions[0];

    const cross = await e.api.delete(`/api/me/sessions/${bobSession.id}`, {
      cookie: alice1.cookie,
    });
    expect(cross.statusCode).toBe(404);
    expect((await e.api.get("/api/me", { cookie: bob.cookie })).statusCode).toBe(200);

    const other = list.find((s: { current: boolean }) => !s.current);
    expect(
      (await e.api.delete(`/api/me/sessions/${other.id}`, { cookie: alice1.cookie })).statusCode,
    ).toBe(200);
    expect((await e.api.get("/api/me", { cookie: alice2.cookie })).statusCode).toBe(401);
    expect(e.auditActions()).toContain("session.revoke");
  });
});

describe("CSRF", () => {
  it("cookie-authenticated writes need an Origin that matches SB_PUBLIC_URL", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    const body = { currentPassword: PASSWORD, newPassword: "another long password" };

    const none_ = await e.api.post("/api/me/password", body, { cookie, origin: null });
    expect(none_.statusCode).toBe(403);
    expect(none_.json().error.code).toBe("csrf_rejected");
    const wrong = await e.api.post("/api/me/password", body, {
      cookie,
      origin: "https://evil.example",
    });
    expect(wrong.statusCode).toBe(403);
    const nullOrigin = await e.api.post("/api/me/password", body, { cookie, origin: "null" });
    expect(nullOrigin.statusCode).toBe(403);
    // Referer is accepted in place of a missing Origin, if it matches
    const refererOk = await e.api.post("/api/me/password", body, {
      cookie,
      origin: null,
      headers: { referer: `${PUBLIC_URL}/settings` },
    });
    expect(refererOk.statusCode).toBe(200);
    const refererBad = await e.api.post("/api/me/password", body, {
      cookie,
      origin: null,
      headers: { referer: "https://evil.example/x" },
    });
    expect(refererBad.statusCode).toBe(403);
    // reads never need it
    expect((await e.api.get("/api/me", { cookie, origin: null })).statusCode).toBe(200);
  });

  it("bearer-authenticated writes are exempt", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const { token } = await e.loginDevice(a);
    const r = await e.api.post(
      "/api/me/password",
      { currentPassword: PASSWORD, newPassword: "another long password" },
      { bearer: token, origin: "https://evil.example" },
    );
    expect(r.statusCode).toBe(200);
  });

  it("without SB_PUBLIC_URL the X-SoundBucket-Client: web header is required", async () => {
    e = makeHttpEnv({ auth: { ...none, cookieSecure: false }, publicUrl: null });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    const body = { currentPassword: PASSWORD, newPassword: "another long password" };
    const missing = await e.api.post("/api/me/password", body, { cookie, origin: null });
    expect(missing.statusCode).toBe(403);
    const wrongValue = await e.api.post("/api/me/password", body, {
      cookie,
      origin: null,
      headers: { "x-soundbucket-client": "mobile" },
    });
    expect(wrongValue.statusCode).toBe(403);
    const ok = await e.api.post("/api/me/password", body, {
      cookie,
      origin: null,
      headers: { "x-soundbucket-client": "web" },
    });
    expect(ok.statusCode).toBe(200);
  });
});

describe("mfa_pending and the TOTP policy", () => {
  it("SB_REQUIRE_TOTP=admins forces an admin to enrol before anything else works", async () => {
    e = makeHttpEnv(); // default policy: admins
    const admin = await e.addUser("root-admin", { admin: true });
    const plain = await e.addUser("alice");

    const { res, cookie } = await e.login(admin);
    expect(res.json().mfaSetupRequired).toBe(true);
    expect(e.opened.sqlite.prepare("SELECT mfa_pending FROM sessions").get()).toEqual({
      mfa_pending: 1,
    });

    // allowed: /api/me, /api/me/totp/*, logout
    const me = await e.api.get("/api/me", { cookie });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ mfaSetupRequired: true, libraries: [] });
    // everything else is refused, admin routes and the library list included
    for (const [m, url] of [
      ["GET", "/api/libraries"],
      ["GET", "/api/me/sessions"],
      ["GET", "/api/admin/users"],
      ["POST", "/api/me/password"],
      ["POST", "/api/me/recovery-codes"],
    ] as const) {
      const r =
        m === "GET" ? await e.api.get(url, { cookie }) : await e.api.post(url, {}, { cookie });
      expect(r.statusCode, url).toBe(403);
      expect(r.json().error.code, url).toBe("mfa_setup_required");
    }

    const { recoveryCodes } = await e.enrolTotp({ cookie });
    expect(recoveryCodes).toHaveLength(10);
    // the same session is released
    expect((await e.api.get("/api/admin/users", { cookie })).statusCode).toBe(200);
    expect((await e.api.get("/api/me", { cookie })).json().mfaSetupRequired).toBe(false);

    // a non-admin is not restricted under "admins"
    const p = await e.login(plain);
    expect(p.res.json().mfaSetupRequired).toBe(false);
    expect((await e.api.get("/api/libraries", { cookie: p.cookie })).statusCode).toBe(200);
  });

  it("enrolling releases only the session that proved the code, not other restricted ones", async () => {
    e = makeHttpEnv(); // admins must enrol
    const admin = await e.addUser("root-admin", { admin: true });
    const mine = await e.login(admin);
    // someone else who only knows the password also holds a restricted session
    const other = await e.login(admin);
    await e.enrolTotp({ cookie: mine.cookie });
    expect((await e.api.get("/api/admin/users", { cookie: mine.cookie })).statusCode).toBe(200);
    const held = await e.api.get("/api/admin/users", { cookie: other.cookie });
    expect(held.statusCode).not.toBe(200);
    expect((await e.api.get("/api/libraries", { cookie: other.cookie })).statusCode).not.toBe(200);
  });

  it("a restricted session can still log out, and public routes stay reachable", async () => {
    e = makeHttpEnv();
    const admin = await e.addUser("root-admin", { admin: true });
    const { cookie } = await e.login(admin);
    // logging in again with a stale restricted cookie works (public route)
    const again = await e.api.post(
      "/api/auth/login",
      { username: admin.username, password: admin.password },
      { cookie },
    );
    expect(again.statusCode).toBe(200);
    expect((await e.api.post("/api/auth/logout", {}, { cookie })).statusCode).toBe(200);
  });

  it("SB_REQUIRE_TOTP=all restricts everyone; =none restricts no one", async () => {
    e = makeHttpEnv({ auth: { requireTotp: "all" } });
    const a = await e.addUser("alice");
    const { res, cookie } = await e.login(a);
    expect(res.json().mfaSetupRequired).toBe(true);
    expect((await e.api.get("/api/libraries", { cookie })).statusCode).toBe(403);
    await e.cleanup();

    e = makeHttpEnv({ auth: { requireTotp: "none" } });
    const admin = await e.addUser("root-admin", { admin: true });
    const l = await e.login(admin);
    expect(l.res.json().mfaSetupRequired).toBe(false);
    expect((await e.api.get("/api/admin/users", { cookie: l.cookie })).statusCode).toBe(200);
  });

  it("a tightened policy also holds back sessions created before the change", async () => {
    e = makeHttpEnv({ auth: none });
    const admin = await e.addUser("root-admin", { admin: true });
    const { cookie } = await e.login(admin);
    expect((await e.api.get("/api/libraries", { cookie })).statusCode).toBe(200);
    // same database, stricter policy (as after a config change and restart)
    e.authConfig.requireTotp = "admins";
    expect((await e.api.get("/api/libraries", { cookie })).statusCode).toBe(403);
  });

  it("TOTP cannot be disabled while the policy requires it, and can otherwise", async () => {
    e = makeHttpEnv({ auth: { requireTotp: "admins" } });
    const admin = await e.addUser("root-admin", { admin: true });
    const plain = await e.addUser("alice");

    const ad = await e.login(admin);
    const adTotp = await e.enrolTotp({ cookie: ad.cookie });
    e.clock.t += 30_000;
    const refused = await e.api.post(
      "/api/me/totp/disable",
      { password: admin.password, code: e.totpNow(adTotp.secret) },
      { cookie: ad.cookie },
    );
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe("totp_required");

    const pl = await e.login(plain);
    const plTotp = await e.enrolTotp({ cookie: pl.cookie });
    e.clock.t += 30_000;
    const badPw = await e.api.post(
      "/api/me/totp/disable",
      { password: "wrong password here", code: e.totpNow(plTotp.secret) },
      { cookie: pl.cookie },
    );
    expect(badPw.statusCode).toBe(403);
    const ok = await e.api.post(
      "/api/me/totp/disable",
      { password: plain.password, code: e.totpNow(plTotp.secret) },
      { cookie: pl.cookie },
    );
    expect(ok.statusCode).toBe(200);
    expect((await e.api.get("/api/me", { cookie: pl.cookie })).json().totpEnabled).toBe(false);
    expect(e.auditActions()).toEqual(expect.arrayContaining(["totp.enrol", "totp.disable"]));
  });

  it("enrolment endpoints: begin twice replaces the secret, wrong code is refused, recovery codes regenerate", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    const no = await e.api.post("/api/me/totp/confirm", { code: "123456" }, { cookie });
    expect(no.statusCode).toBe(409);
    const pw = { password: a.password };
    const b1 = (await e.api.post("/api/me/totp/begin", pw, { cookie })).json();
    expect(b1.otpauthUri).toContain("otpauth://totp/SoundBucket:alice");
    const b2 = (await e.api.post("/api/me/totp/begin", pw, { cookie })).json();
    expect(b2.secret).not.toBe(b1.secret);
    const bad = await e.api.post(
      "/api/me/totp/confirm",
      { code: e.totpNow(b1.secret) },
      { cookie },
    );
    expect(bad.statusCode).toBe(400);
    const good = await e.api.post(
      "/api/me/totp/confirm",
      { code: e.totpNow(b2.secret) },
      { cookie },
    );
    expect(good.statusCode).toBe(200);
    // already on: begin is refused (a stolen session cannot swap the secret)
    expect((await e.api.post("/api/me/totp/begin", pw, { cookie })).statusCode).toBe(409);

    const first = good.json().recoveryCodes as string[];
    // The password alone is no longer enough: a current TOTP code is required too.
    const pwOnly = await e.api.post("/api/me/recovery-codes", { password: a.password }, { cookie });
    expect(pwOnly.statusCode).toBe(403);
    expect(pwOnly.json().error).toMatchObject({
      code: "step_up_required",
      factors: ["password", "totp"],
    });
    e.clock.t += 30_000;
    const wrongCode = await e.api.post(
      "/api/me/recovery-codes",
      { password: a.password, code: e.totpNow(b2.secret, 5) },
      { cookie },
    );
    expect(wrongCode.statusCode).toBe(403);
    expect(wrongCode.json().error.code).toBe("invalid_code");
    const regen = await e.api.post(
      "/api/me/recovery-codes",
      { password: a.password, code: e.totpNow(b2.secret) },
      { cookie },
    );
    const second = regen.json().recoveryCodes as string[];
    expect(second).toHaveLength(10);
    expect(second).not.toEqual(first);
    e.clock.t += 30_000;
    const wrongPw = await e.api.post(
      "/api/me/recovery-codes",
      { password: "nope nope nope", code: e.totpNow(b2.secret) },
      { cookie },
    );
    expect(wrongPw.statusCode).toBe(403);
    expect(wrongPw.json().error.code).toBe("invalid_credentials");
    expect(e.auditActions()).toContain("recovery.regenerate");
    expect(e.auditActions()).toContain("stepup.fail");
  });
});

describe("misc HTTP behaviour", () => {
  it("every /api response, errors included, is no-store", async () => {
    e = makeHttpEnv();
    for (const url of ["/api/version", "/api/me", "/api/admin/users", "/api/zzz"]) {
      expect((await e.api.get(url)).headers["cache-control"], url).toBe("no-store");
    }
  });

  it("malformed JSON is a 400 in the standard format", async () => {
    e = makeHttpEnv();
    const res = await e.app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("bad_request");
  });

  it("GET /api/me returns the profile with library roles", async () => {
    e = makeHttpEnv({ auth: none });
    const a = await e.addUser("alice");
    const lib = e.svc.libraries.create({ name: "Books", kind: "book", prefix: "books" });
    e.svc.libraries.setGrant({
      libraryId: lib.id,
      userId: a.id,
      role: "listener",
      canDownload: false,
    });
    const { cookie } = await e.login(a);
    const me = (await e.api.get("/api/me", { cookie })).json();
    expect(me).toMatchObject({
      username: "alice",
      isAdmin: false,
      totpEnabled: false,
      mfaSetupRequired: false,
      libraries: [
        { id: lib.id, name: "Books", kind: "book", role: "listener", canDownload: false },
      ],
    });
    expect(JSON.stringify(me)).not.toMatch(/prefix|passwordHash|totpSecret/i);
  });
});

describe("worker route marker", () => {
  it("a route under /api/worker/ that is not marked as a worker route is refused with 401", async () => {
    e = makeHttpEnv({
      auth: none,
      configure: (app) => {
        app.get("/api/worker/v1/unmarked", async () => ({ leaked: true }));
        app.get("/api/worker/v1/marked", { config: { worker: true } }, async () => ({ ok: true }));
      },
    });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    const unmarked = await e.api.get("/api/worker/v1/unmarked");
    expect(unmarked.statusCode).toBe(401);
    expect(unmarked.body).not.toContain("leaked");
    // A session does not rescue it either; the marked route is left to its own authentication.
    expect((await e.api.get("/api/worker/v1/unmarked", { cookie })).statusCode).toBe(401);
    expect((await e.api.get("/api/worker/v1/marked")).statusCode).toBe(200);
  });
});
