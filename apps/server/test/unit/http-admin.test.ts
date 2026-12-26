import { afterEach, describe, expect, it } from "vitest";
import { AUDIT_ACTIONS } from "../../src/auth/audit.js";
import { type CallOptions, type HttpEnv, makeHttpEnv, PASSWORD } from "../helpers/http-env.js";

let e: HttpEnv;
afterEach(async () => {
  await e?.cleanup();
});

const none = { requireTotp: "none" as const };

async function adminSession() {
  const admin = await e.addUser("root-admin", { admin: true });
  const { cookie } = await e.login(admin);
  return { admin, auth: { cookie } as CallOptions };
}

describe("authorization of every route", () => {
  it("non-admins get 403 and anonymous callers 401 on every /api/admin route", async () => {
    e = makeHttpEnv({ auth: none });
    const user = await e.addUser("alice");
    const { cookie } = await e.login(user);
    const { token } = await e.loginDevice(user);
    const routes = e.app.routeTable.filter((r) => r.url.startsWith("/api/admin/"));
    expect(routes.length).toBeGreaterThanOrEqual(19);
    for (const r of routes) {
      const url = r.url.replace(/:\w+/g, "x");
      const send = (o: CallOptions) =>
        e.api[r.method.toLowerCase() as "get" | "post" | "patch" | "put" | "delete"](
          url,
          ...((r.method === "GET" || r.method === "DELETE" ? [o] : [{}, o]) as [CallOptions]),
        );
      const label = `${r.method} ${r.url}`;
      expect(r.public, label).toBe(false);
      expect((await send({ cookie })).statusCode, `${label} (cookie)`).toBe(403);
      expect((await send({ bearer: token })).statusCode, `${label} (bearer)`).toBe(403);
      expect((await send({})).statusCode, `${label} (anonymous)`).toBe(401);
    }
  });

  it("only the documented routes are reachable without a session", async () => {
    e = makeHttpEnv();
    const publicRoutes = e.app.routeTable
      .filter((r) => r.public)
      .map((r) => `${r.method} ${r.url}`)
      .sort();
    expect(publicRoutes).toEqual(
      [
        "GET /api/invites/:code",
        "GET /api/setup/status",
        "GET /api/version",
        "GET /api/web-config",
        "POST /api/auth/login",
        "POST /api/auth/login/mfa",
        "POST /api/auth/passkey/options",
        "POST /api/auth/passkey/verify",
        "POST /api/client-errors",
        "POST /api/hooks/lidarr",
        "POST /api/invites/:code/accept",
        "POST /api/password-resets/:token",
        "POST /api/setup",
      ].sort(),
    );
    for (const r of e.app.routeTable.filter((r) => !r.public && r.url.startsWith("/api/"))) {
      const url = r.url.replace(/:\w+/g, "x");
      const res = await e.app.inject({
        method: r.method as "GET",
        url,
        payload: r.method === "GET" ? undefined : {},
      });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(401);
    }
  });

  it("percent-encoded paths that route to /api cannot skip the session gate", async () => {
    e = makeHttpEnv({ auth: none });
    const user = await e.addUser("alice");
    const { cookie } = await e.login(user);
    // The router decodes `%61` to `a`, so these reach the /api handlers.
    for (const url of ["/%61pi/admin/users", "/%61pi/me", "/%61%70%69/admin/audit"]) {
      const anon = await e.app.inject({ method: "GET", url });
      expect(anon.statusCode, url).toBe(401);
      expect(anon.headers["cache-control"], url).toBe("no-store");
    }
    expect((await e.api.get("/%61pi/admin/users", { cookie })).statusCode).toBe(403);
    const create = await e.app.inject({
      method: "POST",
      url: "/%61pi/admin/users",
      payload: { username: "mallory", password: PASSWORD, isAdmin: true },
    });
    expect(create.statusCode).toBe(401);
    expect(e.svc.users.findByUsername("mallory")).toBeUndefined();
    // CSRF still applies to a cookie write through an encoded path
    const csrf = await e.api.post("/%61pi/auth/logout", {}, { cookie, origin: null });
    expect(csrf.statusCode).toBe(403);
  });
});

describe("admin: users", () => {
  it("creates, lists, reads and patches users; secrets never appear", async () => {
    e = makeHttpEnv({ auth: none });
    const { auth } = await adminSession();
    const created = await e.api.post(
      "/api/admin/users",
      { username: "Carol", password: PASSWORD, displayName: "Carol C" },
      auth,
    );
    expect(created.statusCode).toBe(201);
    const id = created.json().user.id as string;
    expect(created.json().user).toMatchObject({
      username: "carol",
      isAdmin: false,
      disabled: false,
    });
    expect(JSON.stringify(created.json())).not.toMatch(/hash|secret|argon/i);

    expect(
      (await e.api.post("/api/admin/users", { username: "carol", password: PASSWORD }, auth))
        .statusCode,
    ).toBe(409);
    expect(
      (await e.api.post("/api/admin/users", { username: "x", password: PASSWORD }, auth))
        .statusCode,
    ).toBe(400);

    expect((await e.api.get("/api/admin/users", auth)).json().users).toHaveLength(2);
    expect((await e.api.get(`/api/admin/users/${id}`, auth)).json().user.displayName).toBe(
      "Carol C",
    );
    expect((await e.api.get("/api/admin/users/missing", auth)).statusCode).toBe(404);

    const patched = await e.api.patch(
      `/api/admin/users/${id}`,
      { displayName: "CC", isAdmin: true, ...e.stepUp() },
      auth,
    );
    expect(patched.json().user).toMatchObject({ displayName: "CC", isAdmin: true });
    expect((await e.api.patch(`/api/admin/users/${id}`, {}, auth)).statusCode).toBe(400);
    expect(e.auditActions()).toEqual(expect.arrayContaining(["user.create", "user.update"]));
  });

  it("admin label: set, trim, clear, validate, audit; only admins ever see it", async () => {
    e = makeHttpEnv({ auth: none });
    const { auth } = await adminSession();
    const dave = await e.addUser("xx_dragon42_xx");
    const url = `/api/admin/users/${dave.id}`;

    expect((await e.api.get(url, auth)).json().user.adminLabel).toBeNull();
    const set = await e.api.patch(url, { adminLabel: "  Uncle Dave  " }, auth);
    expect(set.statusCode).toBe(200);
    expect(set.json().user.adminLabel).toBe("Uncle Dave");
    expect((await e.api.get(url, auth)).json().user.adminLabel).toBe("Uncle Dave");
    const listed = (await e.api.get("/api/admin/users", auth)).json().users as {
      username: string;
      adminLabel: string | null;
    }[];
    expect(listed.find((u) => u.username === "xx_dragon42_xx")?.adminLabel).toBe("Uncle Dave");

    const audit = e.opened.sqlite
      .prepare("SELECT action, target_user_id t, details_json d FROM audit_events ORDER BY id DESC")
      .get() as { action: string; t: string; d: string };
    expect(audit.action).toBe("user.update");
    expect(audit.t).toBe(dave.id);
    expect(JSON.parse(audit.d).adminLabel).toEqual({ from: null, to: "Uncle Dave" });

    // invalid values change nothing
    for (const bad of ["x".repeat(65), "a\nb", "a\u0007b", "tab\there", 7, false] as unknown[]) {
      const r = await e.api.patch(url, { adminLabel: bad }, auth);
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect((await e.api.patch(url, { adminLabel: "x".repeat(64) }, auth)).statusCode).toBe(200);
    expect((await e.api.get(url, auth)).json().user.adminLabel).toHaveLength(64);

    // "" and null clear it
    expect((await e.api.patch(url, { adminLabel: "" }, auth)).json().user.adminLabel).toBeNull();
    await e.api.patch(url, { adminLabel: "Again" }, auth);
    expect((await e.api.patch(url, { adminLabel: null }, auth)).json().user.adminLabel).toBeNull();
    expect((await e.api.patch(url, { adminLabel: "   " }, auth)).json().user.adminLabel).toBeNull();

    // the labelled user, a non-admin, never sees it and cannot set it
    await e.api.patch(url, { adminLabel: "Uncle Dave" }, auth);
    const { cookie } = await e.login(dave);
    const me = await e.api.get("/api/me", { cookie });
    expect(me.statusCode).toBe(200);
    expect(JSON.stringify(me.json())).not.toMatch(/adminLabel|admin_label|Uncle Dave/);
    expect((await e.api.patch(url, { adminLabel: "Mine" }, { cookie })).statusCode).toBe(403);
    expect((await e.api.get(url, { cookie })).statusCode).toBe(403);
  });

  it("refuses to disable or demote the last active admin (also yourself)", async () => {
    e = makeHttpEnv({ auth: none });
    const { admin, auth } = await adminSession();
    const demote = await e.api.patch(`/api/admin/users/${admin.id}`, { isAdmin: false }, auth);
    expect(demote.statusCode).toBe(409);
    expect(demote.json().error.code).toBe("last_admin");
    const disable = await e.api.patch(`/api/admin/users/${admin.id}`, { disabled: true }, auth);
    expect(disable.statusCode).toBe(409);
    expect((await e.api.get("/api/me", auth)).statusCode).toBe(200);

    // with a second admin both are fine
    const second = await e.addUser("second-admin", { admin: true });
    expect(
      (await e.api.patch(`/api/admin/users/${second.id}`, { isAdmin: false }, auth)).statusCode,
    ).toBe(200);
    expect(
      (await e.api.patch(`/api/admin/users/${second.id}`, { isAdmin: true, ...e.stepUp() }, auth))
        .statusCode,
    ).toBe(200);
    expect(
      (await e.api.patch(`/api/admin/users/${admin.id}`, { disabled: true }, auth)).statusCode,
    ).toBe(200);
    expect((await e.api.get("/api/me", auth)).statusCode).toBe(401); // disabling revoked the sessions
  });

  it("disabling revokes sessions; enabling lets the user back in", async () => {
    e = makeHttpEnv({ auth: none });
    const { auth } = await adminSession();
    const bob = await e.addUser("bobby");
    const s = await e.login(bob);
    expect(
      (await e.api.patch(`/api/admin/users/${bob.id}`, { disabled: true }, auth)).statusCode,
    ).toBe(200);
    expect((await e.api.get("/api/me", { cookie: s.cookie })).statusCode).toBe(401);
    expect(
      (await e.api.post("/api/auth/login", { username: "bobby", password: PASSWORD })).statusCode,
    ).toBe(401);
    expect(
      (await e.api.patch(`/api/admin/users/${bob.id}`, { disabled: false }, auth)).statusCode,
    ).toBe(200);
    expect(
      (await e.api.post("/api/auth/login", { username: "bobby", password: PASSWORD })).statusCode,
    ).toBe(200);
    expect(e.auditActions()).toEqual(expect.arrayContaining(["user.disable", "user.enable"]));
  });

  it("password reset: link built from SB_PUBLIC_URL, single use, revokes sessions, expires", async () => {
    e = makeHttpEnv({ auth: none });
    const { auth } = await adminSession();
    const bob = await e.addUser("bobby");
    const s = await e.login(bob);
    const r = await e.api.post(`/api/admin/users/${bob.id}/password-reset`, e.stepUp(), auth);
    expect(r.statusCode).toBe(200);
    const url = r.json().url as string;
    expect(url).toMatch(/^https:\/\/sb\.example\.test\/reset\/[A-Za-z0-9_-]{43}$/);
    expect(r.json().code).toBeUndefined();
    const token = url.split("/reset/")[1] as string;

    const weak = await e.api.post(`/api/password-resets/${token}`, { newPassword: "short" });
    expect(weak.statusCode).toBe(400);
    const done = await e.api.post(`/api/password-resets/${token}`, {
      newPassword: "a brand new password",
    });
    expect(done.statusCode).toBe(200);
    expect((await e.api.get("/api/me", { cookie: s.cookie })).statusCode).toBe(401);
    expect(
      (await e.api.post("/api/auth/login", { username: "bobby", password: "a brand new password" }))
        .statusCode,
    ).toBe(200);
    const reuse = await e.api.post(`/api/password-resets/${token}`, {
      newPassword: "yet another password",
    });
    expect(reuse.statusCode).toBe(410);
    expect(e.auditActions()).toEqual(
      expect.arrayContaining(["password.reset.create", "password.reset"]),
    );

    const r2 = await e.api.post(`/api/admin/users/${bob.id}/password-reset`, e.stepUp(), auth);
    const t2 = (r2.json().url as string).split("/reset/")[1];
    e.clock.t += 24 * 3_600_000 + 1000;
    expect(
      (await e.api.post(`/api/password-resets/${t2}`, { newPassword: "a brand new password" }))
        .statusCode,
    ).toBe(410);
    expect(
      (
        await e.api.post("/api/password-resets/unknown-token", {
          newPassword: "a brand new password",
        })
      ).statusCode,
    ).toBe(410);
  });

  it("returns only the code when SB_PUBLIC_URL is unset, and logs a warning", async () => {
    e = makeHttpEnv({ auth: { ...none, cookieSecure: false }, publicUrl: null });
    const admin = await e.addUser("root-admin", { admin: true });
    const { cookie } = await e.login(admin);
    const auth = { cookie, headers: { "x-soundbucket-client": "web" } };
    const bob = await e.addUser("bobby");
    const r = await e.api.post(`/api/admin/users/${bob.id}/password-reset`, e.stepUp(), auth);
    expect(r.json().code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.json().url).toBeUndefined();
    expect(e.logs.some((l) => l.level === 40 && String(l.msg).includes("SB_PUBLIC_URL"))).toBe(
      true,
    );
    const inv = await e.api.post("/api/admin/invites", {}, auth);
    expect(inv.json().code).toBeDefined();
    expect(inv.json().url).toBeUndefined();
  });

  it("TOTP reset clears 2FA and recovery codes and revokes the user's sessions", async () => {
    e = makeHttpEnv({ auth: none });
    const { auth } = await adminSession();
    const bob = await e.addUser("bobby");
    const s = await e.login(bob);
    await e.enrolTotp({ cookie: s.cookie });
    const r = await e.api.post(`/api/admin/users/${bob.id}/totp-reset`, e.stepUp(), auth);
    expect(r.statusCode).toBe(200);
    expect((await e.api.get("/api/me", { cookie: s.cookie })).statusCode).toBe(401);
    const login = await e.api.post("/api/auth/login", { username: "bobby", password: PASSWORD });
    expect(login.json().mfaRequired).toBeUndefined();
    expect(e.opened.sqlite.prepare("SELECT count(*) AS n FROM recovery_codes").get()).toEqual({
      n: 0,
    });
    expect(e.auditActions()).toContain("totp.reset");
    expect((await e.api.post("/api/admin/users/missing/totp-reset", {}, auth)).statusCode).toBe(
      404,
    );
  });

  it("an admin can revoke all sessions of a user", async () => {
    e = makeHttpEnv({ auth: none });
    const { auth } = await adminSession();
    const bob = await e.addUser("bobby");
    const s1 = await e.login(bob);
    const s2 = await e.loginDevice(bob);
    const r = await e.api.delete(`/api/admin/users/${bob.id}/sessions`, auth);
    expect(r.json()).toEqual({ revoked: 2, passkeysRemaining: 0 });
    expect((await e.api.get("/api/me", { cookie: s1.cookie })).statusCode).toBe(401);
    expect((await e.api.get("/api/me", { bearer: s2.token })).statusCode).toBe(401);
    expect(e.auditActions()).toContain("session.revoke");
  });
});

describe("invites over HTTP", () => {
  async function setup() {
    e = makeHttpEnv({ auth: none });
    const s = await adminSession();
    const lib = (
      await e.api.post(
        "/api/admin/libraries",
        { name: "Books", kind: "book", prefix: "books/" },
        s.auth,
      )
    ).json().library;
    return { ...s, lib };
  }
  const codeOf = (url: string) => url.split("/invite/")[1] as string;

  it("create, validate (no grants revealed), accept with grants and a session", async () => {
    const { auth, lib } = await setup();
    const inv = await e.api.post(
      "/api/admin/invites",
      { grants: [{ libraryId: lib.id, role: "listener", canDownload: false }], note: "for dave" },
      auth,
    );
    expect(inv.statusCode).toBe(201);
    expect(inv.json().url).toMatch(/^https:\/\/sb\.example\.test\/invite\/[A-Za-z0-9_-]{43}$/);
    const code = codeOf(inv.json().url);

    const check = await e.api.get(`/api/invites/${code}`);
    expect(check.json()).toEqual({ valid: true, expiresAt: inv.json().expiresAt });
    expect(check.body).not.toMatch(/grant|admin|library/i);
    expect((await e.api.get("/api/invites/nonsense")).json()).toEqual({
      valid: false,
      expiresAt: null,
    });

    const accepted = await e.api.post(`/api/invites/${code}/accept`, {
      username: "Dave",
      password: PASSWORD,
    });
    expect(accepted.statusCode).toBe(201);
    expect(accepted.json().user).toMatchObject({ username: "dave", isAdmin: false });
    expect(accepted.json().token).toBeUndefined();
    const cookie = e.cookieOf(accepted);
    const me = (await e.api.get("/api/me", { cookie })).json();
    expect(me.libraries).toEqual([
      {
        id: lib.id,
        name: "Books",
        kind: "book",
        bookLayout: "folders",
        role: "listener",
        canDownload: false,
        canUpload: false,
        owned: false,
      },
    ]);
    // single use: used up now
    const second = await e.api.post(`/api/invites/${code}/accept`, {
      username: "erin",
      password: PASSWORD,
    });
    expect(second.statusCode).toBe(410);
    expect(second.json().error.code).toBe("invite_used_up");
    expect((await e.api.get(`/api/invites/${code}`)).json().valid).toBe(false);
    expect(e.auditActions()).toEqual(
      expect.arrayContaining(["invite.create", "invite.accept", "user.create"]),
    );

    const listed = (await e.api.get("/api/admin/invites", auth)).json().invites;
    expect(listed[0]).toMatchObject({ status: "used_up", uses: 1, note: "for dave" });
    expect(JSON.stringify(listed)).not.toContain(code);
  });

  it("a device can accept an invite and gets a bearer token", async () => {
    const { auth } = await setup();
    const code = codeOf((await e.api.post("/api/admin/invites", {}, auth)).json().url);
    const r = await e.api.post(`/api/invites/${code}/accept`, {
      username: "phoneuser",
      password: PASSWORD,
      client: "device",
      deviceName: "pixel",
    });
    expect(r.headers["set-cookie"]).toBeUndefined();
    expect((await e.api.get("/api/me", { bearer: r.json().token })).json().username).toBe(
      "phoneuser",
    );
  });

  it("make_admin, expiry, revocation and unknown codes", async () => {
    const { auth } = await setup();
    const adminInv = await e.api.post(
      "/api/admin/invites",
      { makeAdmin: true, ...e.stepUp() },
      auth,
    );
    const r = await e.api.post(`/api/invites/${codeOf(adminInv.json().url)}/accept`, {
      username: "second-admin",
      password: PASSWORD,
    });
    expect(r.json().user.isAdmin).toBe(true);

    const expiring = await e.api.post("/api/admin/invites", { expiresInHours: 1 }, auth);
    e.clock.t += 3_600_000 + 1000;
    const late = await e.api.post(`/api/invites/${codeOf(expiring.json().url)}/accept`, {
      username: "late",
      password: PASSWORD,
    });
    expect(late.statusCode).toBe(410);
    expect(late.json().error.code).toBe("invite_expired");

    const revoked = await e.api.post("/api/admin/invites", {}, auth);
    expect((await e.api.delete(`/api/admin/invites/${revoked.json().id}`, auth)).statusCode).toBe(
      200,
    );
    const rev = await e.api.post(`/api/invites/${codeOf(revoked.json().url)}/accept`, {
      username: "revoked",
      password: PASSWORD,
    });
    expect(rev.statusCode).toBe(410);
    expect(rev.json().error.code).toBe("invite_revoked");
    expect((await e.api.delete("/api/admin/invites/missing", auth)).statusCode).toBe(404);

    const unknown = await e.api.post("/api/invites/not-a-code/accept", {
      username: "x1x",
      password: PASSWORD,
    });
    expect(unknown.statusCode).toBe(404);
    expect(e.auditActions()).toContain("invite.revoke");
  });

  it("is atomic: a taken username consumes nothing and applies no grants", async () => {
    const { auth, lib } = await setup();
    await e.addUser("taken");
    const inv = await e.api.post(
      "/api/admin/invites",
      { grants: [{ libraryId: lib.id, role: "listener" }] },
      auth,
    );
    const code = codeOf(inv.json().url);
    const clash = await e.api.post(`/api/invites/${code}/accept`, {
      username: "TAKEN",
      password: PASSWORD,
    });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe("username_taken");
    expect(e.opened.sqlite.prepare("SELECT uses FROM invites").get()).toEqual({ uses: 0 });
    expect(e.opened.sqlite.prepare("SELECT count(*) AS n FROM library_grants").get()).toEqual({
      n: 0,
    });
    const ok = await e.api.post(`/api/invites/${code}/accept`, {
      username: "fresh-user",
      password: PASSWORD,
    });
    expect(ok.statusCode).toBe(201);
  });

  it("unknown libraries in grants are refused at creation", async () => {
    const { auth } = await setup();
    const r = await e.api.post(
      "/api/admin/invites",
      { grants: [{ libraryId: "missing", role: "listener" }] },
      auth,
    );
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe("unknown_library");
  });

  it("a library listed twice in grants is refused at creation (accept would always fail)", async () => {
    const { auth, lib } = await setup();
    const r = await e.api.post(
      "/api/admin/invites",
      {
        grants: [
          { libraryId: lib.id, role: "listener" },
          { libraryId: lib.id, role: "library_admin" },
        ],
      },
      auth,
    );
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe("invalid_request");
  });

  it("accepting is rate limited per IP (shared with setup and reset)", async () => {
    const { auth } = await setup();
    const code = codeOf(
      (await e.api.post("/api/admin/invites", { maxUses: 100 }, auth)).json().url,
    );
    let status = 0;
    for (let i = 0; i < 25; i++) {
      const r = await e.api.post(
        `/api/invites/${code}/accept`,
        { username: "x", password: "short" },
        { ip: "192.0.2.77" },
      );
      status = r.statusCode;
      if (status === 429) {
        expect(r.headers["retry-after"]).toBeDefined();
        break;
      }
    }
    expect(status).toBe(429);
    expect(e.auditActions()).toContain("rate_limit");
    // another IP is fine
    const ok = await e.api.post(
      `/api/invites/${code}/accept`,
      { username: "other-user", password: PASSWORD },
      { ip: "192.0.2.78" },
    );
    expect(ok.statusCode).toBe(201);
  });
});

describe("libraries and grants", () => {
  const fakeMedia = (objects: Record<string, string[]>, calls: string[] = []) => ({
    list: async function* (prefix: string) {
      calls.push(prefix);
      for (const key of objects[prefix] ?? []) yield { key };
    },
  });

  it("create warns (but still allows) when the prefix has no objects; only lists, never writes", async () => {
    const calls: string[] = [];
    e = makeHttpEnv({ auth: none, media: fakeMedia({ "books/": ["books/a.m4b"] }, calls) });
    const { auth } = await adminSession();
    const withObjects = await e.api.post(
      "/api/admin/libraries",
      { name: "Books", kind: "book", prefix: "books" },
      auth,
    );
    expect(withObjects.statusCode).toBe(201);
    expect(withObjects.json().library.prefix).toBe("books/");
    expect(withObjects.json().warnings).toEqual([]);
    const empty = await e.api.post(
      "/api/admin/libraries",
      { name: "Music", kind: "music", prefix: "music/" },
      auth,
    );
    expect(empty.statusCode).toBe(201);
    expect(empty.json().warnings[0]).toContain("no objects found");
    expect(calls).toEqual(["books/", "music/"]);
  });

  it("a bucket error is a warning, not a failure", async () => {
    e = makeHttpEnv({
      auth: none,
      media: {
        list: () => ({
          [Symbol.asyncIterator]: () => ({
            next: async (): Promise<IteratorResult<{ key: string }>> => {
              throw new Error("bucket unreachable");
            },
          }),
        }),
      },
    });
    const { auth } = await adminSession();
    const r = await e.api.post(
      "/api/admin/libraries",
      { name: "Books", kind: "book", prefix: "books/" },
      auth,
    );
    expect(r.statusCode).toBe(201);
    expect(r.json().warnings[0]).toContain("bucket unreachable");
  });

  it("normalises and validates prefixes, refuses overlaps and duplicate names", async () => {
    e = makeHttpEnv({ auth: none });
    const { auth } = await adminSession();
    const mk = (name: string, prefix: string) =>
      e.api.post("/api/admin/libraries", { name, kind: "book", prefix }, auth);
    expect((await mk("A", "audio/books")).json().library.prefix).toBe("audio/books/");
    expect((await mk("B", "/abs")).statusCode).toBe(400);
    expect((await mk("C", "a/../b")).statusCode).toBe(400);
    expect((await mk("D", "_system/x")).statusCode).toBe(400);
    for (const clash of ["audio/", "audio/books/sub", "audio/books"]) {
      const r = await mk(`n-${clash}`, clash);
      expect(r.statusCode, clash).toBe(409);
      expect(r.json().error.code).toBe("prefix_overlap");
    }
    expect((await mk("A", "other/")).json().error.code).toBe("name_taken");
    expect((await mk("E", "audio/booksy")).statusCode).toBe(201); // sibling, not a child
  });

  it("patch and delete (delete never touches the bucket), with audit rows", async () => {
    const calls: string[] = [];
    e = makeHttpEnv({ auth: none, media: fakeMedia({}, calls) });
    const { auth } = await adminSession();
    const lib = (
      await e.api.post("/api/admin/libraries", { name: "A", kind: "book", prefix: "a/" }, auth)
    ).json().library;
    const user = await e.addUser("alice");
    await e.api.put(`/api/admin/libraries/${lib.id}/grants/${user.id}`, { role: "listener" }, auth);
    const p = await e.api.patch(
      `/api/admin/libraries/${lib.id}`,
      { name: "A2", prefix: "a2" },
      auth,
    );
    expect(p.json().library).toMatchObject({ name: "A2", prefix: "a2/" });
    expect(p.json().warnings).toHaveLength(1);
    expect(
      (await e.api.patch("/api/admin/libraries/missing", { name: "x" }, auth)).statusCode,
    ).toBe(404);
    const callsBeforeDelete = calls.length;
    expect((await e.api.delete(`/api/admin/libraries/${lib.id}`, auth)).statusCode).toBe(200);
    expect(calls.length).toBe(callsBeforeDelete);
    expect((await e.api.get("/api/admin/libraries", auth)).json().libraries).toEqual([]);
    expect(e.opened.sqlite.prepare("SELECT count(*) AS n FROM library_grants").get()).toEqual({
      n: 0,
    });
    expect((await e.api.delete(`/api/admin/libraries/${lib.id}`, auth)).statusCode).toBe(404);
    expect(e.auditActions()).toEqual(
      expect.arrayContaining(["library.create", "library.update", "library.delete"]),
    );
  });

  it("grants CRUD, and GET /api/libraries only lists what the user can access", async () => {
    e = makeHttpEnv({ auth: none });
    const { auth } = await adminSession();
    const mk = async (name: string, prefix: string) =>
      (await e.api.post("/api/admin/libraries", { name, kind: "book", prefix }, auth)).json()
        .library;
    const books = await mk("Books", "books/");
    const music = await mk("Music", "music/");
    const alice = await e.addUser("alice");
    const { cookie } = await e.login(alice);

    expect((await e.api.get("/api/libraries", { cookie })).json().libraries).toEqual([]);
    const put = await e.api.put(
      `/api/admin/libraries/${books.id}/grants/${alice.id}`,
      { role: "listener", canDownload: false },
      auth,
    );
    expect(put.statusCode).toBe(200);
    expect(put.json().grant).toMatchObject({ role: "listener", canDownload: false });
    const mine = (await e.api.get("/api/libraries", { cookie })).json().libraries;
    expect(mine).toEqual([
      {
        id: books.id,
        name: "Books",
        kind: "book",
        bookLayout: "folders",
        role: "listener",
        canDownload: false,
        canUpload: false,
        owned: false,
      },
    ]);
    expect(JSON.stringify(mine)).not.toContain("prefix");
    // admins see everything
    expect(
      (await e.api.get("/api/libraries", auth))
        .json()
        .libraries.map((l: { id: string }) => l.id)
        .sort(),
    ).toEqual([books.id, music.id].sort());

    expect(
      (await e.api.get(`/api/admin/libraries/${books.id}/grants/${alice.id}`, auth)).json().grant
        .userId,
    ).toBe(alice.id);
    expect(
      (await e.api.get(`/api/admin/libraries/${books.id}/grants`, auth)).json().grants,
    ).toHaveLength(1);
    expect(
      (
        await e.api.put(
          `/api/admin/libraries/${books.id}/grants/${alice.id}`,
          { role: "owner" },
          auth,
        )
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await e.api.put(
          `/api/admin/libraries/${books.id}/grants/missing`,
          { role: "listener" },
          auth,
        )
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await e.api.put(
          `/api/admin/libraries/missing/grants/${alice.id}`,
          { role: "listener" },
          auth,
        )
      ).statusCode,
    ).toBe(404);
    expect(
      (await e.api.delete(`/api/admin/libraries/${books.id}/grants/${alice.id}`, auth)).statusCode,
    ).toBe(200);
    expect(
      (await e.api.delete(`/api/admin/libraries/${books.id}/grants/${alice.id}`, auth)).statusCode,
    ).toBe(404);
    expect((await e.api.get("/api/libraries", { cookie })).json().libraries).toEqual([]);
    expect(e.auditActions()).toEqual(expect.arrayContaining(["grant.set", "grant.remove"]));
  });

  it("a library admin cannot grant access to anyone", async () => {
    e = makeHttpEnv({ auth: none });
    const { auth } = await adminSession();
    const lib = (
      await e.api.post(
        "/api/admin/libraries",
        { name: "Books", kind: "book", prefix: "books/" },
        auth,
      )
    ).json().library;
    const la = await e.addUser("libadmin");
    const target = await e.addUser("target");
    await e.api.put(
      `/api/admin/libraries/${lib.id}/grants/${la.id}`,
      { role: "library_admin" },
      auth,
    );
    const { cookie } = await e.login(la);
    // they do have the role...
    expect((await e.api.get("/api/libraries", { cookie })).json().libraries[0].role).toBe(
      "library_admin",
    );
    // ...but every grant route is closed to them, including self-escalation paths
    const grant = await e.api.put(
      `/api/admin/libraries/${lib.id}/grants/${target.id}`,
      { role: "listener" },
      { cookie },
    );
    expect(grant.statusCode).toBe(403);
    expect(
      (await e.api.delete(`/api/admin/libraries/${lib.id}/grants/${la.id}`, { cookie })).statusCode,
    ).toBe(403);
    expect(
      (
        await e.api.post(
          "/api/admin/invites",
          { grants: [{ libraryId: lib.id, role: "listener" }] },
          { cookie },
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (await e.api.get("/api/libraries", { cookie: (await e.login(target)).cookie })).json()
        .libraries,
    ).toEqual([]);
  });

  it("authorizer helpers: listener vs library_admin, admins everywhere, 404 without access", async () => {
    e = makeHttpEnv({
      auth: none,
      configure: (app) => {
        app.get("/api/probe/:libraryId/:role", async (req) => {
          const p = req.params as { libraryId: string; role: "listener" | "library_admin" };
          return { role: app.authorizer.requireLibraryRole(req, p.libraryId, p.role).role };
        });
      },
    });
    const { auth } = await adminSession();
    const lib = (
      await e.api.post(
        "/api/admin/libraries",
        { name: "Books", kind: "book", prefix: "books/" },
        auth,
      )
    ).json().library;
    const alice = await e.addUser("alice");
    const bob = await e.addUser("bobby");
    e.svc.libraries.setGrant({ libraryId: lib.id, userId: alice.id, role: "listener" });
    const a = { cookie: (await e.login(alice)).cookie };
    const b = { cookie: (await e.login(bob)).cookie };

    expect((await e.api.get(`/api/probe/${lib.id}/listener`, a)).json()).toEqual({
      role: "listener",
    });
    expect((await e.api.get(`/api/probe/${lib.id}/library_admin`, a)).statusCode).toBe(403);
    expect((await e.api.get(`/api/probe/${lib.id}/listener`, b)).statusCode).toBe(404);
    expect((await e.api.get(`/api/probe/${lib.id}/listener`, auth)).json()).toEqual({
      role: "library_admin",
    });
    expect((await e.api.get("/api/probe/missing/listener", auth)).statusCode).toBe(404);
    expect((await e.api.get(`/api/probe/${lib.id}/listener`)).statusCode).toBe(401);
    expect(e.app.authorizer.accessibleLibraryIds(alice.id)).toEqual([lib.id]);
    expect(e.app.authorizer.accessibleLibraryIds(bob.id)).toEqual([]);
  });
});

describe("audit", () => {
  it("lists events newest first with cursor paging, admin only", async () => {
    e = makeHttpEnv({ auth: none });
    const { auth } = await adminSession();
    for (let i = 0; i < 6; i++)
      await e.api.post("/api/auth/login", {
        username: "root-admin",
        password: "wrong wrong wrong",
      });
    const page1 = (await e.api.get("/api/admin/audit?limit=4", auth)).json();
    expect(page1.events).toHaveLength(4);
    expect(page1.nextBefore).not.toBeNull();
    const page2 = (
      await e.api.get(`/api/admin/audit?limit=4&before=${page1.nextBefore}`, auth)
    ).json();
    expect(page2.events[0].id).toBeLessThan(page1.events[3].id);
    expect(page1.events[0].action).toBe("login.fail");
    expect((await e.api.get("/api/admin/audit?limit=0", auth)).statusCode).toBe(400);
    expect(
      (await e.api.get("/api/admin/audit?action=login.fail&limit=50", auth))
        .json()
        .events.every((x: { action: string }) => x.action === "login.fail"),
    ).toBe(true);
  });

  it("every audit action type is written by some HTTP flow", async () => {
    e = makeHttpEnv(); // default policy (admins)
    const token = e.svc.setup.issueToken() as string;
    const setup = await e.api.post("/api/setup", {
      token,
      username: "root-admin",
      password: PASSWORD,
    });
    const cookie = e.cookieOf(setup);
    const auth: CallOptions = { cookie };
    const totp = await e.enrolTotp(auth); // totp.enrol
    const code = () => e.stepUp(totp.secret).totpCode;
    await e.api.post("/api/me/recovery-codes", { password: PASSWORD, code: code() }, auth); // recovery.regenerate

    // login.fail, login.ok, mfa.fail, mfa.ok, recovery.use
    await e.api.post("/api/auth/login", { username: "root-admin", password: "wrong wrong wrong" });
    e.clock.t += 60_000;
    const ch = (
      await e.api.post("/api/auth/login", { username: "root-admin", password: PASSWORD })
    ).json().challenge;
    await e.api.post("/api/auth/login/mfa", { challenge: ch, code: "000000" });
    await e.api.post("/api/auth/login/mfa", { challenge: ch, code: e.totpNow(totp.secret) });
    const regen = await e.api.post(
      "/api/me/recovery-codes",
      { password: PASSWORD, code: code() },
      auth,
    );
    const ch2 = (
      await e.api.post("/api/auth/login", { username: "root-admin", password: PASSWORD })
    ).json().challenge;
    await e.api.post("/api/auth/login/mfa", {
      challenge: ch2,
      recoveryCode: regen.json().recoveryCodes[0],
    });

    // users / invites / libraries / grants
    const lib = (
      await e.api.post(
        "/api/admin/libraries",
        { name: "Books", kind: "book", prefix: "books/" },
        auth,
      )
    ).json().library;
    await e.api.patch(`/api/admin/libraries/${lib.id}`, { name: "Books 2" }, auth);
    const inv = (
      await e.api.post(
        "/api/admin/invites",
        { grants: [{ libraryId: lib.id, role: "listener" }] },
        auth,
      )
    ).json();
    const accepted = await e.api.post(`/api/invites/${inv.url.split("/invite/")[1]}/accept`, {
      username: "dave",
      password: PASSWORD,
    });
    const daveId = accepted.json().user.id as string;
    const daveCookie = e.cookieOf(accepted);
    const inv2 = (await e.api.post("/api/admin/invites", {}, auth)).json();
    await e.api.delete(`/api/admin/invites/${inv2.id}`, auth); // invite.revoke
    await e.api.post("/api/admin/users", { username: "erin-new", password: PASSWORD }, auth); // user.create
    await e.api.patch(`/api/admin/users/${daveId}`, { displayName: "Dave" }, auth); // user.update
    await e.api.patch(`/api/admin/users/${daveId}`, { disabled: true }, auth); // user.disable
    await e.api.patch(`/api/admin/users/${daveId}`, { disabled: false }, auth); // user.enable
    await e.api.patch(`/api/admin/users/${daveId}`, { musicRequests: "approval" }, auth); // user.music_requests
    await e.api.put(
      `/api/admin/libraries/${lib.id}/grants/${daveId}`,
      { role: "library_admin" },
      auth,
    );
    await e.api.delete(`/api/admin/libraries/${lib.id}/grants/${daveId}`, auth);
    await e.api.delete(`/api/admin/libraries/${lib.id}`, auth);

    // password reset + change, totp reset, session revoke, logout, totp.disable
    // stepup.fail, then stepup.ok with the reset
    await e.api.post(
      `/api/admin/users/${daveId}/password-reset`,
      { currentPassword: "wrong wrong wrong", totpCode: code() },
      auth,
    );
    const reset = await e.api.post(
      `/api/admin/users/${daveId}/password-reset`,
      e.stepUp(totp.secret),
      auth,
    );
    await e.api.post(`/api/password-resets/${reset.json().url.split("/reset/")[1]}`, {
      newPassword: "a brand new password",
    });
    const dave2 = (await e.login({ username: "dave", password: "a brand new password" })).cookie;
    await e.api.post(
      "/api/me/password",
      { currentPassword: "a brand new password", newPassword: "yet another password" },
      { cookie: dave2 },
    );
    await e.api.delete(`/api/admin/users/${daveId}/sessions`, auth);
    await e.api.post(`/api/admin/users/${daveId}/totp-reset`, e.stepUp(totp.secret), auth);
    expect(daveCookie).toBeTruthy();
    // totp.disable needs a non-admin with 2FA
    const dave3 = (await e.login({ username: "dave", password: "yet another password" })).cookie;
    const dTotp = await e.enrolTotp({ cookie: dave3 }, "yet another password");
    e.clock.t += 60_000;
    // admins policy: dave is not an admin, so disabling is allowed
    await e.api.post(
      "/api/me/totp/disable",
      { password: "yet another password", code: e.totpNow(dTotp.secret) },
      { cookie: dave3 },
    );
    const dave4 = (await e.login({ username: "dave", password: "yet another password" })).cookie;
    const sessions = (await e.api.get("/api/me/sessions", { cookie: dave4 })).json().sessions;
    const mine = sessions.find((s: { current: boolean }) => !s.current);
    if (mine) await e.api.delete(`/api/me/sessions/${mine.id}`, { cookie: dave4 });
    await e.api.post("/api/auth/logout", {}, { cookie: dave4 });
    // rate_limit
    for (let i = 0; i < 11; i++)
      await e.api.post(
        "/api/auth/login",
        { username: "ghost", password: "wrong wrong wrong" },
        { ip: "192.0.2.9" },
      );
    await e.api.post(
      "/api/auth/login",
      { username: "ghost", password: "wrong wrong wrong" },
      { ip: "192.0.2.9" },
    );

    const seen = new Set(e.auditActions());
    // library.scan is written by the phase 2 scan route (http-media.test.ts) and import.abs by the
    // CLI importer (import-abs.test.ts); neither route is mounted in this environment.
    // The podcast actions are written by the phase 4 routes (podcasts-http.test.ts), not mounted here.
    const elsewhere = new Set([
      "library.scan",
      "import.abs",
      "podcast.add",
      "podcast.update",
      "podcast.remove",
      "episode.pin",
      // Skip-segment admin actions are written by the skip routes (skip-segments.test.ts).
      "segment.restore",
      "segment.delete",
      "segment.refresh",
      // YouTube admin actions are written by the YouTube routes (youtube-sources.test.ts).
      "youtube.enabled",
      "youtube.disabled",
      "youtube.settings",
      "youtube.cookies",
      "youtube.ytdlp_update",
      "youtube.unblock",
      // Written by the fetch-worker admin routes (youtube-worker.test.ts).
      "youtube.worker_create",
      "youtube.worker_rename",
      "youtube.worker_revoke",
      "youtube.worker_rotate",
      "youtube.worker_first_seen",
      // Phase 5 upload actions are written by the upload routes (uploads-http.test.ts).
      "upload.complete",
      "upload.delete",
      "upload.abort_admin",
      // Phase 6 Drive actions are written by the Drive routes (drive-connections.test.ts); the
      // library and sharing ones arrive with their routes in later steps of the phase.
      "drive.connect",
      "drive.reconnect",
      "drive.disconnect",
      "drive.disconnect_admin",
      "drive.rename",
      "drive.library_create",
      "drive.share",
      "drive.unshare",
      "drive.credential_failed",
      // Phase 7 request and webhook actions are written by the Lidarr routes (lidarr-requests.test.ts,
      // lidarr-webhook.test.ts); user.music_requests is written by the admin PATCH above.
      "request.create",
      "request.approve",
      "request.reject",
      "request.cancel",
      "request.delete",
      "request.retry",
      "request.send_failed",
      "lidarr.webhook_auth_failed",
      // Library purge actions need the uploads service and are written by library-purge.test.ts.
      "library.purge",
      "library.purge_failed",
      // Phase 9a OAuth actions need SB_MCP on and are written by oauth.test.ts.
      "oauth.client_registered",
      "oauth.granted",
      "oauth.denied",
      "oauth.revoked",
      "oauth.refresh_reuse",
      // Snippet sharing audit rows are written by shares-http.test.ts and shares-cache-admin.test.ts.
      "share.create",
      "share.revoke",
      "share.cache_clear",
      // Phase 9b MCP tool audit rows are written by mcp-tools.test.ts and mcp-admin.test.ts.
      "mcp.write",
      "mcp.admin_read",
      // Passkey audit rows are written by http-passkeys.test.ts (and cli-users.test.ts).
      "passkey.add",
      "passkey.rename",
      "passkey.remove",
      "passkey.counter_regression",
    ]);
    const missing = AUDIT_ACTIONS.filter((a) => !seen.has(a) && !elsewhere.has(a));
    expect(missing).toEqual([]);

    // rows carry the actor / target / ip where it makes sense
    const row = e.opened.sqlite
      .prepare(
        "SELECT actor_user_id, target_user_id, ip FROM audit_events WHERE action = 'grant.set'",
      )
      .get() as { actor_user_id: string; target_user_id: string; ip: string };
    expect(row.target_user_id).toBe(daveId);
    expect(row.actor_user_id).toBeTruthy();
    expect(row.ip).toBeTruthy();
    // no secrets in any audit row
    const all = JSON.stringify(e.opened.sqlite.prepare("SELECT * FROM audit_events").all());
    expect(all).not.toContain(PASSWORD);
    expect(all).not.toContain(token);
  });
});
