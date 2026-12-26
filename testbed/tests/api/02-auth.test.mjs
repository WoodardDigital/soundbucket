import assert from "node:assert/strict";
import { test } from "node:test";
import { Api, login, withTotp } from "../../lib.mjs";
import { as, BASE, CREDS, destructive, IDS, web } from "./_ctx.mjs";

const tmpName = (p) => `${p}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const PASS = "testbed-temp-pass-1234";

test("wrong password is 401 invalid_credentials", async () => {
  const api = new Api(BASE);
  const r = await api.json("POST", "/api/auth/login", {
    body: { username: CREDS.users.member.username, password: `wrong-${Date.now()}` },
    expect: 401,
  });
  assert.equal(r.data.error.code, "invalid_credentials");
});

test("web session: cookie, /api/me, CSRF on writes, logout", async () => {
  const api = await web("member");
  // `__Host-sb_session` over https (the bed), `sb_session` over plain http.
  assert.ok(
    api.cookies.has("__Host-sb_session") || api.cookies.has("sb_session"),
    "session cookie set",
  );
  const me = await api.get("/api/me");
  assert.equal(me.username, CREDS.users.member.username);
  assert.equal(me.isAdmin, false);
  assert.ok(Array.isArray(me.libraries) && me.libraries.length > 0);
  assert.ok(me.uploads && typeof me.uploads.chunkBytes === "number");
  // A cookie write from a foreign origin is refused.
  const bad = await api.json("POST", "/api/auth/logout", {
    headers: { origin: "https://evil.example" },
    expect: 403,
  });
  assert.equal(bad.data.error.code, "csrf_rejected");
  // From the public origin it works.
  await api.post("/api/auth/logout");
  const after = await api.json("GET", "/api/me", { expect: 401 });
  assert.equal(after.data.error.code, "unauthorized");
});

test("device session: bearer token, session list, revoke one session", async () => {
  const a = await login(BASE, CREDS.users.member);
  const b = await login(BASE, CREDS.users.member);
  assert.ok(a.token && b.token && a.token !== b.token);
  const { sessions } = await a.get("/api/me/sessions");
  const current = sessions.find((s) => s.current);
  assert.equal(current.kind, "device");
  const other = sessions.find((s) => !s.current && s.deviceName === "testbed" && s.id);
  assert.ok(other);
  // b's session is one of the others; end every non-current testbed device session but a.
  const bSessions = (await b.get("/api/me/sessions")).sessions.find((s) => s.current);
  await a.del(`/api/me/sessions/${bSessions.id}`);
  const gone = await b.json("GET", "/api/me", { expect: 401 });
  assert.equal(gone.status, 401);
  await a.post("/api/auth/logout");
});

test("two-factor login (the seeded ops admin)", {
  skip: CREDS.users.ops?.totpSecret ? false : "no TOTP user",
}, async () => {
  const anon = new Api(BASE);
  const first = await anon.post("/api/auth/login", {
    username: CREDS.users.ops.username,
    password: CREDS.users.ops.password,
    client: "device",
  });
  assert.equal(first.mfaRequired, true);
  assert.ok(first.challenge);
  const wrong = await anon.json("POST", "/api/auth/login/mfa", {
    body: { challenge: first.challenge, code: "000000" },
    expect: [401, 200],
  });
  // 000000 could, very rarely, be the real code.
  if (wrong.status === 401) assert.equal(wrong.data.error.code, "invalid_code");
  const ops = await login(BASE, CREDS.users.ops);
  assert.equal(ops.session.user.totpEnabled, true);
  assert.equal(ops.session.user.isAdmin, true);
});

test("TOTP enrolment, recovery code login and disable", destructive(), async () => {
  const admin = await as("admin");
  const username = tmpName("totp");
  await admin.post("/api/admin/users", { username, password: PASS });
  const api = await login(BASE, { username, password: PASS });
  const { secret, otpauthUri } = await api.post("/api/me/totp/begin", { password: PASS });
  assert.match(otpauthUri, /^otpauth:\/\/totp\//);
  let recoveryCodes;
  const ok = await withTotp(secret, async (code) => {
    const r = await api.json("POST", "/api/me/totp/confirm", {
      body: { code },
      expect: [200, 400],
    });
    recoveryCodes = r.data.recoveryCodes;
    return { ok: r.status === 200, code: r.data?.error?.code };
  });
  assert.ok(ok.ok);
  assert.equal(recoveryCodes.length, 10);
  // Recovery code login.
  const anon = new Api(BASE);
  const ch = await anon.post("/api/auth/login", { username, password: PASS, client: "device" });
  const s = await anon.post("/api/auth/login/mfa", {
    challenge: ch.challenge,
    recoveryCode: recoveryCodes[0],
  });
  assert.ok(s.token);
  // The same recovery code is single use.
  const ch2 = await anon.post("/api/auth/login", { username, password: PASS, client: "device" });
  const again = await anon.json("POST", "/api/auth/login/mfa", {
    body: { challenge: ch2.challenge, recoveryCode: recoveryCodes[0] },
    expect: 401,
  });
  assert.equal(again.status, 401);
  const off = await withTotp(secret, async (code) => {
    const r = await api.json("POST", "/api/me/totp/disable", {
      body: { password: PASS, code },
      expect: [200, 403],
    });
    return { ok: r.status === 200, code: r.data?.error?.code };
  });
  assert.ok(off.ok);
  const me = await api.get("/api/me");
  assert.equal(me.totpEnabled, false);
  await admin.patch(`/api/admin/users/${me.id}`, { disabled: true });
});

test("invites: create, check, accept with grants, revoke", destructive(), async () => {
  const admin = await as("admin");
  const inv = await admin.post("/api/admin/invites", {
    expiresInHours: 1,
    maxUses: 1,
    grants: [{ libraryId: IDS.libraries.music, role: "listener", canDownload: false }],
    note: "testbed",
  });
  const code = inv.url ? inv.url.split("/").pop() : inv.code;
  assert.ok(code);
  const anon = new Api(BASE);
  const check = await anon.get(`/api/invites/${code}`);
  assert.equal(check.valid, true);
  const username = tmpName("inv");
  const r = await anon.json("POST", `/api/invites/${code}/accept`, {
    body: { username, password: PASS, client: "device" },
    expect: 201,
  });
  const user = anon.withToken(r.data.token);
  const me = await user.get("/api/me");
  assert.deepEqual(
    me.libraries.map((l) => [l.id, l.canDownload]),
    [[IDS.libraries.music, false]],
  );
  const used = await anon.get(`/api/invites/${code}`);
  assert.equal(used.valid, false);
  // Revoke a second invite.
  const inv2 = await admin.post("/api/admin/invites", { expiresInHours: 1 });
  await admin.del(`/api/admin/invites/${inv2.id}`);
  const list = await admin.get("/api/admin/invites");
  assert.equal(list.invites.find((i) => i.id === inv2.id).status, "revoked");
  await admin.patch(`/api/admin/users/${me.id}`, { disabled: true });
});

test("password reset link, then disable/enable", destructive(), async () => {
  const admin = await as("admin");
  const username = tmpName("reset");
  const { user } = await admin.post("/api/admin/users", { username, password: PASS });
  // Admin resets need a step-up: the admin's own password, plus a code when the admin has 2FA.
  const { password: adminPassword, totpSecret } = CREDS.users.admin;
  const sendReset = async (totpCode) => {
    const r = await admin.json("POST", `/api/admin/users/${user.id}/password-reset`, {
      body: { currentPassword: adminPassword, ...(totpCode ? { totpCode } : {}) },
      expect: [200, 403],
    });
    return { ok: r.status === 200, code: r.data?.error?.code, data: r.data };
  };
  const sent = totpSecret ? await withTotp(totpSecret, sendReset) : await sendReset();
  assert.ok(sent.ok, JSON.stringify(sent.data));
  const link = sent.data;
  const token = link.url ? link.url.split("/").pop() : link.code;
  const anon = new Api(BASE);
  await anon.post(`/api/password-resets/${token}`, { newPassword: "testbed-new-pass-5678" });
  const again = await anon.json("POST", `/api/password-resets/${token}`, {
    body: { newPassword: "testbed-new-pass-9999" },
    expect: 410,
  });
  assert.equal(again.data.error.code, "invalid_reset_token");
  await login(BASE, { username, password: "testbed-new-pass-5678" });
  await admin.patch(`/api/admin/users/${user.id}`, { disabled: true });
  const refused = await anon.json("POST", "/api/auth/login", {
    body: { username, password: "testbed-new-pass-5678" },
    expect: 401,
  });
  assert.equal(refused.data.error.code, "invalid_credentials");
});

test("members are refused admin routes", async () => {
  const member = await as("member");
  const r = await member.json("GET", "/api/admin/users", { expect: 403 });
  assert.equal(r.data.error.code, "admin_required");
});

test("preferences follow the account across sessions", destructive(), async () => {
  const a = await login(BASE, CREDS.users.member);
  const r = await a.patch("/api/me/preferences", {
    homeFilter: "music",
    theme: "classic",
    musicView: "artists",
  });
  assert.equal(r.preferences.homeFilter, "music");
  const b = await login(BASE, CREDS.users.member);
  const me = await b.get("/api/me");
  assert.equal(me.preferences.theme, "classic");
  const bad = await b.json("PATCH", "/api/me/preferences", {
    body: { booksLibrary: IDS.libraries.music },
    expect: 400,
  });
  assert.equal(bad.data.error.code, "invalid_library_kind");
  await b.patch("/api/me/preferences", {
    homeFilter: "all",
    theme: "modern",
    musicView: "overview",
  });
  await a.post("/api/auth/logout");
  await b.post("/api/auth/logout");
});
