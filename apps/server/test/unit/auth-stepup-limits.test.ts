import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { LOGIN_ACCOUNT_LIMIT, LOGIN_ACCOUNT_WINDOW_MS } from "../../src/auth/rate-limit.js";
import { createSemaphore } from "../../src/auth/semaphore.js";
import { rateLimitKeyOf } from "../../src/http/client-ip.js";
import { FAILURE_AUDIT } from "../../src/http/context.js";
import {
  clearSessionCookies,
  LEGACY_SESSION_COOKIE,
  readSessionCookie,
  SESSION_COOKIE,
  sessionCookies,
} from "../../src/http/cookies.js";
import { auditedUsername } from "../../src/http/routes/auth.js";
import { type CallOptions, type HttpEnv, makeHttpEnv, PASSWORD } from "../helpers/http-env.js";

let e: HttpEnv;
afterEach(async () => {
  await e?.cleanup();
});

const none = { requireTotp: "none" as const };
const wrong = "wrong wrong wrong";

const auditRows = (action: string) =>
  (
    e.opened.sqlite
      .prepare(
        "SELECT target_user_id t, details_json d FROM audit_events WHERE action = ? ORDER BY id",
      )
      .all(action) as { t: string | null; d: string | null }[]
  ).map((r) => ({ t: r.t, d: r.d ? (JSON.parse(r.d) as Record<string, unknown>) : null }));

async function adminSession() {
  const admin = await e.addUser("root-admin", { admin: true });
  const { cookie } = await e.login(admin);
  return { admin, auth: { cookie } as CallOptions };
}

describe("rate-limit keys (A1)", () => {
  it("keeps IPv4 as is and cuts IPv6 to its /64", () => {
    expect(rateLimitKeyOf("203.0.113.7")).toBe("203.0.113.7");
    expect(rateLimitKeyOf("::ffff:203.0.113.7")).toBe("203.0.113.7");
    const a = rateLimitKeyOf("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
    expect(a).toBe("2001:db8:1:2::/64");
    expect(rateLimitKeyOf("2001:0db8:0001:0002::1")).toBe(a);
    expect(rateLimitKeyOf("2001:DB8:1:2:ffff::")).toBe(a);
    expect(rateLimitKeyOf("2001:db8:1:3::1")).not.toBe(a);
    expect(rateLimitKeyOf("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(rateLimitKeyOf("::1")).toBe("0:0:0:0::/64");
    expect(rateLimitKeyOf("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(rateLimitKeyOf("not an ip")).toBe("not an ip");
  });

  it("addresses rotated inside one /64 share the login buckets", async () => {
    e = makeHttpEnv({ auth: none });
    await e.addUser("alice");
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      const ip = `2001:db8:5:6::${(i + 1).toString(16)}`;
      codes.push(
        (await e.api.post("/api/auth/login", { username: "alice", password: wrong }, { ip }))
          .statusCode,
      );
    }
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes.slice(10)).toEqual([429, 429]);
    // Another /64 is another bucket.
    expect(
      (
        await e.api.post(
          "/api/auth/login",
          { username: "alice", password: wrong },
          { ip: "2001:db8:5:7::1" },
        )
      ).statusCode,
    ).toBe(401);
  });
});

describe("per-username password limit (A1 part 2)", () => {
  const ipN = (i: number) => `198.51.100.${i + 1}`;

  it("pauses password login for a name after too many wrong passwords from anywhere", async () => {
    e = makeHttpEnv({ auth: none });
    const alice = await e.addUser("alice");
    for (let i = 0; i < LOGIN_ACCOUNT_LIMIT; i++) {
      const r = await e.api.post(
        "/api/auth/login",
        { username: "Alice", password: wrong },
        { ip: ipN(i) },
      );
      expect(r.statusCode).toBe(401);
    }
    // Locked: even the right password is refused for now, from a fresh address.
    const locked = await e.api.post(
      "/api/auth/login",
      { username: "alice", password: alice.password },
      { ip: "192.0.2.200" },
    );
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error.code).toBe("rate_limited");
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
    expect(Number(locked.headers["retry-after"])).toBeLessThanOrEqual(
      LOGIN_ACCOUNT_WINDOW_MS / 1000,
    );
    // Another account is not affected.
    await e.addUser("bobby");
    expect(
      (await e.api.post("/api/auth/login", { username: "bobby", password: PASSWORD })).statusCode,
    ).toBe(200);

    // The pause is short: after the window the right password works again.
    e.clock.t += LOGIN_ACCOUNT_WINDOW_MS + 1000;
    expect(
      (
        await e.api.post(
          "/api/auth/login",
          { username: "alice", password: alice.password },
          { ip: "192.0.2.200" },
        )
      ).statusCode,
    ).toBe(200);
  });

  it("answers the same for a name that does not exist (no enumeration)", async () => {
    e = makeHttpEnv({ auth: none });
    const statuses: number[] = [];
    for (let i = 0; i <= LOGIN_ACCOUNT_LIMIT; i++) {
      statuses.push(
        (
          await e.api.post(
            "/api/auth/login",
            { username: "nobody-here", password: wrong },
            { ip: ipN(i) },
          )
        ).statusCode,
      );
    }
    expect(statuses.filter((s) => s === 401)).toHaveLength(LOGIN_ACCOUNT_LIMIT);
    expect(statuses.at(-1)).toBe(429);
  });

  it("does not count successful logins, and leaves reset links and signed-in sessions alone", async () => {
    e = makeHttpEnv({ auth: none });
    const alice = await e.addUser("alice");
    for (let i = 0; i < LOGIN_ACCOUNT_LIMIT + 5; i++) {
      const r = await e.api.post(
        "/api/auth/login",
        { username: "alice", password: alice.password },
        { ip: ipN(i) },
      );
      expect(r.statusCode).toBe(200);
    }
    const { cookie } = await e.login(alice);
    for (let i = 0; i < LOGIN_ACCOUNT_LIMIT; i++) {
      await e.api.post("/api/auth/login", { username: "alice", password: wrong }, { ip: ipN(i) });
    }
    // Signed-in sessions keep working.
    expect((await e.api.get("/api/me", { cookie })).statusCode).toBe(200);
    // A reset link is a separate way in and still works.
    const { token } = e.svc.resets.create({ userId: alice.id });
    expect(
      (await e.api.post(`/api/password-resets/${token}`, { newPassword: "a brand new password" }))
        .statusCode,
    ).toBe(200);
  });
});

describe("failed-login audit rows (A1, A9)", () => {
  it("are throttled per address key, and the next row says how many were left out", async () => {
    e = makeHttpEnv({ auth: none });
    for (let i = 0; i < 12; i++) {
      await e.api.post(
        "/api/auth/login",
        { username: `ghost${i}`, password: wrong },
        { ip: `2001:db8:9:9::${i + 1}` },
      );
    }
    expect(auditRows("login.fail")).toHaveLength(FAILURE_AUDIT.PER_KEY);
    e.clock.t += FAILURE_AUDIT.WINDOW_MS + 1000;
    await e.api.post(
      "/api/auth/login",
      { username: "ghost-late", password: wrong },
      { ip: "2001:db8:9:9::99" },
    );
    const rows = auditRows("login.fail");
    expect(rows).toHaveLength(FAILURE_AUDIT.PER_KEY + 1);
    expect(rows.at(-1)?.d).toMatchObject({ suppressed: 12 - FAILURE_AUDIT.PER_KEY });
  });

  it("keep a typed unknown name only if it looks like a username", async () => {
    expect(auditedUsername("Bob.Smith", false)).toBe("bob.smith");
    expect(auditedUsername("correct horse battery", false)).toBe("(not a username)");
    expect(auditedUsername("x", false)).toBe("(not a username)");
    expect(auditedUsername("alice", true)).toBe("alice");
    e = makeHttpEnv({ auth: none });
    await e.api.post("/api/auth/login", { username: "my secret pass!", password: wrong });
    const [row] = auditRows("login.fail");
    expect(row?.d).toEqual({ username: "(not a username)", reason: "unknown_user" });
  });
});

describe("admin step-up (A2)", () => {
  it("password reset: required, wrong, refused for yourself, then works (audited)", async () => {
    e = makeHttpEnv({ auth: none });
    const { admin, auth } = await adminSession();
    const bob = await e.addUser("bobby");
    const url = `/api/admin/users/${bob.id}/password-reset`;

    const missing = await e.api.post(url, {}, auth);
    expect(missing.statusCode).toBe(403);
    expect(missing.json().error).toMatchObject({ code: "step_up_required", factors: ["password"] });

    const bad = await e.api.post(url, { currentPassword: wrong }, auth);
    expect(bad.statusCode).toBe(403);
    expect(bad.json().error.code).toBe("step_up_failed");
    expect(auditRows("stepup.fail").at(-1)).toMatchObject({
      t: admin.id,
      d: { purpose: "admin.password_reset", factor: "password" },
    });

    const self = await e.api.post(`/api/admin/users/${admin.id}/password-reset`, e.stepUp(), auth);
    expect(self.statusCode).toBe(403);
    expect(self.json().error.code).toBe("self_target_refused");
    const selfTotp = await e.api.post(`/api/admin/users/${admin.id}/totp-reset`, e.stepUp(), auth);
    expect(selfTotp.json().error.code).toBe("self_target_refused");

    const ok = await e.api.post(url, e.stepUp(), auth);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().url).toMatch(/\/reset\//);
    expect(auditRows("stepup.ok").at(-1)?.d).toEqual({ purpose: "admin.password_reset" });
    expect(e.svc.resets.validate(String(ok.json().url).split("/reset/")[1] as string).ok).toBe(
      true,
    );
  });

  it("asks an admin with 2FA for a code as well, and checks it", async () => {
    e = makeHttpEnv({ auth: none });
    const { auth } = await adminSession();
    const totp = await e.enrolTotp(auth);
    const bob = await e.addUser("bobby");
    const url = `/api/admin/users/${bob.id}/totp-reset`;

    const pwOnly = await e.api.post(url, { currentPassword: PASSWORD }, auth);
    expect(pwOnly.json().error).toMatchObject({
      code: "step_up_required",
      factors: ["password", "totp"],
    });
    e.clock.t += 30_000;
    const badCode = await e.api.post(
      url,
      { currentPassword: PASSWORD, totpCode: e.totpNow(totp.secret, 5) },
      auth,
    );
    expect(badCode.json().error.code).toBe("step_up_failed");
    expect(auditRows("stepup.fail").at(-1)?.d).toMatchObject({ factor: "totp" });

    expect((await e.api.post(url, e.stepUp(totp.secret), auth)).statusCode).toBe(200);
  });

  it("admin invites, new admins and promotions need it; other changes do not", async () => {
    e = makeHttpEnv({ auth: none });
    const { auth } = await adminSession();

    expect((await e.api.post("/api/admin/invites", {}, auth)).statusCode).toBe(201);
    const inv = await e.api.post("/api/admin/invites", { makeAdmin: true }, auth);
    expect(inv.json().error.code).toBe("step_up_required");
    expect(e.svc.invites.list().filter((i) => i.invite.makeAdmin)).toHaveLength(0);
    expect(
      (await e.api.post("/api/admin/invites", { makeAdmin: true, ...e.stepUp() }, auth)).statusCode,
    ).toBe(201);

    const create = await e.api.post(
      "/api/admin/users",
      { username: "boss", password: PASSWORD, isAdmin: true },
      auth,
    );
    expect(create.json().error.code).toBe("step_up_required");
    expect(e.svc.users.findByUsername("boss")).toBeUndefined();
    expect(
      (
        await e.api.post(
          "/api/admin/users",
          { username: "boss", password: PASSWORD, isAdmin: true, ...e.stepUp() },
          auth,
        )
      ).statusCode,
    ).toBe(201);

    const carol = await e.addUser("carol");
    const promote = await e.api.patch(
      `/api/admin/users/${carol.id}`,
      { isAdmin: true, displayName: "C" },
      auth,
    );
    expect(promote.json().error.code).toBe("step_up_required");
    expect(e.svc.users.getById(carol.id)).toMatchObject({ isAdmin: false, displayName: null });
    // Step-up fields alone are not a change.
    expect((await e.api.patch(`/api/admin/users/${carol.id}`, e.stepUp(), auth)).statusCode).toBe(
      400,
    );
    // Demoting and editing need no step-up.
    const boss = e.svc.users.findByUsername("boss");
    expect(
      (await e.api.patch(`/api/admin/users/${boss?.id}`, { isAdmin: false }, auth)).statusCode,
    ).toBe(200);
    expect(
      (await e.api.patch(`/api/admin/users/${carol.id}`, { displayName: "Carol" }, auth))
        .statusCode,
    ).toBe(200);
  });
});

describe("PATCH /api/admin/users/:id is atomic (A6)", () => {
  it("a refused change applies nothing and writes no audit row", async () => {
    e = makeHttpEnv({ auth: none });
    const { admin, auth } = await adminSession();
    const r = await e.api.patch(
      `/api/admin/users/${admin.id}`,
      { musicRequests: "approval", displayName: "Boss", isAdmin: false },
      auth,
    );
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("last_admin");
    expect(e.svc.users.getById(admin.id)).toMatchObject({
      musicRequests: "off",
      displayName: null,
      isAdmin: true,
    });
    expect(auditRows("user.music_requests")).toHaveLength(0);
    expect(auditRows("user.update")).toHaveLength(0);

    // Enabling plus a refused demotion: the enable is rolled back too.
    const other = await e.addUser("other-admin", { admin: true });
    e.svc.users.disable(other.id);
    const both = await e.api.patch(
      `/api/admin/users/${admin.id}`,
      { disabled: true, musicRequests: "approval" },
      auth,
    );
    expect(both.statusCode).toBe(409);
    expect(e.svc.users.getById(admin.id)?.musicRequests).toBe("off");
  });
});

describe("reset links expire when the password changes (A3)", () => {
  it("by self-service change, by another reset, and on disable", async () => {
    e = makeHttpEnv({ auth: none });
    const bob = await e.addUser("bobby");
    const { cookie } = await e.login(bob);
    const first = e.svc.resets.create({ userId: bob.id });
    expect(
      (
        await e.api.post(
          "/api/me/password",
          { currentPassword: PASSWORD, newPassword: "a brand new password" },
          { cookie },
        )
      ).statusCode,
    ).toBe(200);
    expect(e.svc.resets.validate(first.token)).toEqual({ ok: false, reason: "used" });
    const late = await e.api.post(`/api/password-resets/${first.token}`, {
      newPassword: "attacker password!!",
    });
    expect(late.statusCode).toBe(410);

    const second = e.svc.resets.create({ userId: bob.id });
    e.svc.users.disable(bob.id);
    expect(e.svc.resets.validate(second.token).ok).toBe(false);
  });
});

describe("session cookie name (A4)", () => {
  it("helpers: set the prefixed name over https, clear the legacy one; plain http keeps the old", () => {
    const https = sessionCookies("tok", 60, true);
    expect(https[0]).toMatch(
      /^__Host-sb_session=tok; Max-Age=60; Path=\/; HttpOnly; SameSite=Lax; Secure$/,
    );
    expect(https[1]).toMatch(/^sb_session=; Max-Age=0;/);
    expect(https.join()).not.toMatch(/Domain=/i);
    expect(sessionCookies("tok", 60, false)).toEqual([
      "sb_session=tok; Max-Age=60; Path=/; HttpOnly; SameSite=Lax",
    ]);
    expect(clearSessionCookies(true).map((c) => c.split("=")[0])).toEqual([
      SESSION_COOKIE,
      LEGACY_SESSION_COOKIE,
    ]);
    expect(clearSessionCookies(false).map((c) => c.split("=")[0])).toEqual([LEGACY_SESSION_COOKIE]);
    expect(readSessionCookie("sb_session=old; __Host-sb_session=new")).toEqual({
      token: "new",
      name: SESSION_COOKIE,
    });
    expect(readSessionCookie("a=1; sb_session=old")).toEqual({
      token: "old",
      name: LEGACY_SESSION_COOKIE,
    });
    expect(readSessionCookie("__Host-sb_session=; sb_session=old")?.token).toBe("old");
    expect(readSessionCookie(undefined)).toBeUndefined();
  });

  it("accepts a legacy cookie during the move and switches the browser to the new name", async () => {
    e = makeHttpEnv({ auth: none });
    const alice = await e.addUser("alice");
    const { cookie } = await e.login(alice);
    expect(cookie.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    const token = cookie.split("=")[1] as string;
    // Issued under the old name: a session from before this version's first start (S4).
    e.opened.sqlite
      .prepare("UPDATE sessions SET created_at = ? WHERE user_id = ?")
      .run(e.svc.legacyCookieCutoverAt - 1, alice.id);
    const legacy = `${LEGACY_SESSION_COOKIE}=${token}`;
    const me = await e.api.get("/api/me", { cookie: legacy });
    expect(me.statusCode).toBe(200);
    const set = [me.headers["set-cookie"]].flat().join("\n");
    expect(set).toContain(`${SESSION_COOKIE}=${token};`);
    expect(set).toMatch(/^sb_session=; Max-Age=0/m);
    // Already on the new name and not slid: nothing to set.
    expect((await e.api.get("/api/me", { cookie })).headers["set-cookie"]).toBeUndefined();
    // A planted legacy cookie does not override the prefixed one.
    const other = await e.addUser("mallory");
    const planted = (await e.login(other)).cookie.split("=")[1];
    const both = await e.api.get("/api/me", { cookie: `sb_session=${planted}; ${cookie}` });
    expect(both.json().username).toBe("alice");
    // Logout clears both names.
    const out = await e.api.post("/api/auth/logout", {}, { cookie });
    const cleared = [out.headers["set-cookie"]].flat().join("\n");
    expect(cleared).toMatch(/^__Host-sb_session=; Max-Age=0/m);
    expect(cleared).toMatch(/^sb_session=; Max-Age=0/m);
  });

  it("plain http keeps working with the old name", async () => {
    e = makeHttpEnv({ auth: { ...none, cookieSecure: false }, publicUrl: null });
    const alice = await e.addUser("alice");
    const { cookie } = await e.login(alice);
    expect(cookie.startsWith("sb_session=")).toBe(true);
    expect((await e.api.get("/api/me", { cookie })).statusCode).toBe(200);
    const out = await e.api.post(
      "/api/auth/logout",
      {},
      { cookie, headers: { "x-soundbucket-client": "web" } },
    );
    expect([out.headers["set-cookie"]].flat().join("\n")).not.toContain("__Host-");
  });
});

describe("OAuth (A7, A8)", () => {
  const pkce = () => {
    const verifier = randomBytes(32).toString("base64url");
    return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
  };

  it("a re-consent that changes scopes ends the tokens issued before it", async () => {
    e = makeHttpEnv({ auth: none, mcp: {} });
    const alice = await e.addUser("alice");
    const client = e.svc.oauth.registerClient({
      name: "App",
      redirectUris: ["https://app.example/cb"],
    });
    const connect = (scopes: ("library:read" | "library:write")[]) => {
      const grant = e.svc.oauth.grant(alice.id, client.id, scopes);
      const p = pkce();
      const code = e.svc.oauth.issueCode({
        grantId: grant.id,
        redirectUri: "https://app.example/cb",
        codeChallenge: p.challenge,
        resource: "https://sb.example.test/mcp",
        scopes,
      });
      return e.svc.oauth.exchangeCode({
        code,
        clientId: client.id,
        redirectUri: "https://app.example/cb",
        verifier: p.verifier,
      }).tokens;
    };
    const first = connect(["library:read"]);
    expect(e.svc.oauth.authenticate(first.accessToken)?.scopes).toEqual(["library:read"]);
    // Same scopes again: earlier tokens stay.
    const same = connect(["library:read"]);
    expect(e.svc.oauth.authenticate(first.accessToken)).not.toBeNull();
    // Wider scopes: earlier tokens (and refresh tokens) end; the new ones carry the new scopes.
    const wider = connect(["library:read", "library:write"]);
    expect(e.svc.oauth.authenticate(first.accessToken)).toBeNull();
    expect(e.svc.oauth.authenticate(same.accessToken)).toBeNull();
    expect(() => e.svc.oauth.refresh({ token: same.refreshToken, clientId: client.id })).toThrow();
    expect(e.svc.oauth.authenticate(wider.accessToken)?.scopes).toEqual([
      "library:read",
      "library:write",
    ]);
  });

  it("limits the unauthenticated token and revoke endpoints per address", async () => {
    e = makeHttpEnv({ auth: none, mcp: {} });
    const form = { "content-type": "application/x-www-form-urlencoded" };
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) {
      const path = i % 2 ? "/oauth/revoke" : "/oauth/token";
      const r = await e.app.inject({
        method: "POST",
        url: path,
        headers: form,
        payload: "token=junk&grant_type=refresh_token&client_id=nope&refresh_token=junk",
        remoteAddress: "2001:db8:77::1",
      });
      statuses.push(r.statusCode);
    }
    expect(statuses.slice(0, 60).every((s) => s !== 429)).toBe(true);
    expect(statuses[60]).toBe(429);
    // Junk tokens are answered without a row being found or written.
    expect(e.svc.oauth.revokeToken("junk")).toBeNull();
  });
});

describe("semaphore", () => {
  it("lets `max` run, queues up to `queue`, refuses the rest", async () => {
    const s = createSemaphore({ max: 2, queue: 1 });
    const a = await s.acquire();
    const b = await s.acquire();
    const waiting = s.acquire();
    expect(await s.acquire()).toBeNull();
    expect(s.waiting).toBe(1);
    a?.();
    a?.(); // a second release is ignored
    const c = await waiting;
    expect(c).not.toBeNull();
    expect(s.active).toBe(2);
    b?.();
    c?.();
    expect(s.active).toBe(0);
  });
});
