import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSecrets } from "../../src/auth/crypto.js";
import { hashPassword } from "../../src/auth/password.js";
import { CredentialUnavailableError } from "../../src/drive/credentials.js";
import { createDrive } from "../../src/drive/index.js";
import {
  assertWriteInScope,
  s3LibraryPrefixes,
  WriteScopeViolationError,
} from "../../src/storage/write-scope.js";
import { uploadedBytes } from "../../src/uploads/quota.js";
import {
  type DriveEnv,
  driveSettings,
  makeDriveEnv,
  SERVER_CLIENT_ID,
  SERVER_CLIENT_SECRET,
  USER_CLIENT_SECRET,
} from "../helpers/drive-env.js";
import { PASSWORD, PUBLIC_URL } from "../helpers/http-env.js";

let e: DriveEnv;
beforeEach(async () => {
  e = await makeDriveEnv();
});
afterEach(async () => {
  await e.cleanup();
});

const dump = (table: string) =>
  JSON.stringify(e.http.opened.sqlite.prepare(`SELECT * FROM ${table}`).all());
const cred = (id: string) =>
  e.http.opened.sqlite.prepare("SELECT * FROM drive_credentials WHERE id = ?").get(id) as Record<
    string,
    unknown
  >;

function addLibrary(ownerId: string, credentialId: string | null, name = "Drive Books") {
  e.http.opened.sqlite
    .prepare(
      `INSERT INTO libraries (id, name, kind, prefix, owner_user_id, storage_type, credential_id, created_at, updated_at)
       VALUES (?, ?, 'book', ?, ?, 'gdrive', ?, 1, 1)`,
    )
    .run(`lib-${name}`, name, `drive/lib-${name}/`, ownerId, credentialId);
  return `lib-${name}`;
}

describe("access gating", () => {
  it("is off by default and per-user: admins always, others only with can_use_drive", async () => {
    const off = await makeDriveEnv({ config: { enabled: false } });
    const u = await off.user("alice");
    const r = await off.http.api.post("/api/drive/connections", { mode: "server" }, off.as(u));
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("drive_disabled");
    await off.cleanup();

    const a = await e.user("alice");
    const nope = await e.user("nodrive", { canUseDrive: false });
    const root = await e.user("root", { admin: true });
    const denied = await e.http.api.post("/api/drive/connections", { mode: "server" }, e.as(nope));
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("drive_not_allowed");
    expect(
      (await e.http.api.post("/api/drive/connections", { mode: "server" }, e.as(a))).statusCode,
    ).toBe(201);
    expect(
      (await e.http.api.post("/api/drive/connections", { mode: "server" }, e.as(root))).statusCode,
    ).toBe(201);

    const st = (await e.http.api.get("/api/drive/status", e.as(nope))).json();
    expect(st).toMatchObject({ enabled: true, canConnect: false, modes: [], serverApp: null });
    const sa = (await e.http.api.get("/api/drive/status", e.as(a))).json();
    expect(sa).toMatchObject({
      enabled: true,
      canConnect: true,
      modes: ["byo", "service_account", "server"],
      serverApp: { available: true, scopeLevel: "file" },
      redirectUri: `${PUBLIC_URL}/api/drive/oauth/callback`,
      maxLibraries: 3,
      ownedLibraries: 0,
      readOnly: false,
    });
    expect((await e.http.api.get("/api/drive/status", e.as(root))).json().maxLibraries).toBeNull();
    const me = (await e.http.api.get("/api/me", e.as(a))).json();
    expect(me.drive).toEqual({ enabled: true, canConnect: true, connections: 1 });
  });

  it("refuses a mode that is not configured", async () => {
    const only = await makeDriveEnv({ config: { modes: ["byo"] } });
    const u = await only.user("alice");
    const r = await only.http.api.post(
      "/api/drive/connections",
      { mode: "service_account", serviceAccountKey: "{}" },
      only.as(u),
    );
    expect(r.json().error.code).toBe("drive_mode_unavailable");
    const s = await only.http.api.post("/api/drive/connections", { mode: "server" }, only.as(u));
    expect(s.json().error.code).toBe("drive_mode_unavailable");
    await only.cleanup();
  });

  it("is rate limited per user", async () => {
    const u = await e.user("alice");
    for (let i = 0; i < 10; i++) {
      expect(
        (await e.http.api.post("/api/drive/connections", { mode: "server" }, e.as(u))).statusCode,
      ).toBe(201);
    }
    const r = await e.http.api.post("/api/drive/connections", { mode: "server" }, e.as(u));
    expect(r.statusCode).toBe(429);
  });
});

describe("mode A: own OAuth client, end to end", () => {
  it("connects, stores the refresh token sealed, and shows the account", async () => {
    const s = await e.user("alice");
    const { id, cb } = await e.connectByo(s);
    expect(cb.statusCode).toBe(302);
    expect(cb.headers.location).toBe(`/library/drive/connect?connection=${id}&result=ok`);

    // The authorise URL: PKCE S256, offline + consent, exactly the read scope, our redirect.
    const q = new URL(cb.authUrl).searchParams;
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("access_type")).toBe("offline");
    expect(q.get("prompt")).toBe("consent");
    expect(q.get("include_granted_scopes")).toBe("false");
    expect(q.get("response_type")).toBe("code");
    expect(q.get("scope")).toBe("https://www.googleapis.com/auth/drive.readonly");
    expect(q.get("redirect_uri")).toBe(`${PUBLIC_URL}/api/drive/oauth/callback`);
    expect(q.get("state")?.length).toBeGreaterThanOrEqual(43);

    const view = (await e.http.api.get(`/api/drive/connections/${id}`, e.as(s))).json().connection;
    expect(view).toMatchObject({
      mode: "byo",
      scopeLevel: "read",
      status: "connected",
      accountEmail: "listener@example.test",
      saEmail: null,
      libraries: [],
    });
    expect(Object.keys(view)).not.toContain("accountId");

    const raw = dump("drive_credentials");
    expect(raw).not.toContain(USER_CLIENT_SECRET);
    for (const secret of e.fake.issuedSecrets) expect(raw).not.toContain(secret);
    expect(cred(id).refresh_enc).toMatch(/^v1:/);
    expect(cred(id).client_enc).toMatch(/^v1:/);
    // Our own call reached the fake with a bearer and the generic user agent.
    const about = e.fake.requests.find((r) => r.path === "/drive/v3/about");
    expect(about?.authorization).toMatch(/^Bearer ya29\./);
    expect(about?.userAgent).toBe("SoundBucket/test");
  });

  it("scopeLevel write asks for the full scope, and the test route calls about once", async () => {
    const s = await e.user("alice");
    const { id, cb } = await e.connectByo(s, { scopeLevel: "write" });
    expect(new URL(cb.authUrl).searchParams.get("scope")).toBe(
      "https://www.googleapis.com/auth/drive",
    );
    const before = e.fake.count("GET", /\/about$/);
    const t = await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(s));
    expect(t.statusCode).toBe(200);
    expect(t.json().connection.status).toBe("connected");
    expect(e.fake.count("GET", /\/about$/) - before).toBe(1);
    expect(e.fake.count("POST", /\/token$/)).toBeGreaterThanOrEqual(2); // exchange, then a refresh
  });

  it("validates the client id and secret shape", async () => {
    const s = await e.user("alice");
    for (const body of [
      { mode: "byo", clientId: "nope", clientSecret: "x".repeat(20) },
      { mode: "byo", clientId: "a-b-c-12345678.apps.googleusercontent.com", clientSecret: "short" },
      { mode: "byo" },
    ]) {
      const r = await e.http.api.post("/api/drive/connections", body, e.as(s));
      expect(r.statusCode).toBe(400);
      expect(r.json().error.code).toBe("invalid_client");
    }
  });
});

describe("OAuth security", () => {
  it("rejects wrong, expired, replayed and foreign state; a bad state burns the row", async () => {
    const a = await e.user("alice");
    const b = await e.user("bob");
    const { id } = await e.connectByo(a);

    const wrong = await e.http.api.get("/api/drive/oauth/callback?code=x&state=nope", e.as(a));
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error.code).toBe("oauth_state_invalid");
    expect(
      (await e.http.api.get("/api/drive/oauth/callback?code=x", e.as(a))).json().error.code,
    ).toBe("oauth_state_invalid");

    // replay
    const first = await e.authorizeAndCallback(a, id);
    expect(first.statusCode).toBe(302);
    const replay = await e.http.api.get(
      `/api/drive/oauth/callback?${first.visit.callbackQuery}`,
      e.as(a),
    );
    expect(replay.json().error.code).toBe("oauth_state_invalid");

    // expiry
    const auth = (
      await e.http.api.post(`/api/drive/connections/${id}/authorize`, {}, e.as(a))
    ).json().authUrl as string;
    e.http.opened.sqlite.prepare("UPDATE drive_oauth_states SET expires_at = 1").run();
    const late = e.fake.consent(auth);
    const expired = await e.http.api.get(
      `/api/drive/oauth/callback?${late.callbackQuery}`,
      e.as(a),
    );
    expect(expired.json().error.code).toBe("oauth_state_invalid");

    // another user's state: refused, and the state is gone for its owner too
    const auth2 = (
      await e.http.api.post(`/api/drive/connections/${id}/authorize`, {}, e.as(a))
    ).json().authUrl as string;
    const stolen = e.fake.consent(auth2);
    const asBob = await e.http.api.get(
      `/api/drive/oauth/callback?${stolen.callbackQuery}`,
      e.as(b),
    );
    expect(asBob.json().error.code).toBe("oauth_state_invalid");
    const asAlice = await e.http.api.get(
      `/api/drive/oauth/callback?${stolen.callbackQuery}`,
      e.as(a),
    );
    expect(asAlice.json().error.code).toBe("oauth_state_invalid");
  });

  it("is public (the state is the credential); a web state still needs its owner's session", async () => {
    expect(e.http.app.routeTable.find((r) => r.url === "/api/drive/oauth/callback")?.public).toBe(
      true,
    );
    // Unknown state without a session: invalid, not 401.
    const r = await e.http.api.get("/api/drive/oauth/callback?code=x&state=y");
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe("oauth_state_invalid");

    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    const auth = (
      await e.http.api.post(`/api/drive/connections/${id}/authorize`, {}, e.as(a))
    ).json().authUrl as string;
    const visit = e.fake.consent(auth);
    const anon = await e.http.api.get(`/api/drive/oauth/callback?${visit.callbackQuery}`);
    expect(anon.statusCode).toBe(400);
    expect(anon.json().error.code).toBe("oauth_state_invalid");
    // ...and the attempt burned the state: the owner cannot use it afterwards either.
    const late = await e.http.api.get(`/api/drive/oauth/callback?${visit.callbackQuery}`, e.as(a));
    expect(late.json().error.code).toBe("oauth_state_invalid");
  });

  it("access_denied redirects with result=denied and keeps the credential pending", async () => {
    const a = await e.user("alice");
    const created = await e.http.api.post(
      "/api/drive/connections",
      {
        mode: "byo",
        clientId: "user-app-654321.apps.googleusercontent.com",
        clientSecret: USER_CLIENT_SECRET,
      },
      e.as(a),
    );
    const id = created.json().connection.id as string;
    const cb = await e.authorizeAndCallback(a, id, { deny: true });
    expect(cb.statusCode).toBe(302);
    expect(cb.headers.location).toBe(
      `/library/drive/connect?connection=${id}&result=denied&reason=oauth_denied`,
    );
    expect(
      (await e.http.api.get(`/api/drive/connections/${id}`, e.as(a))).json().connection.status,
    ).toBe("pending");
  });

  it("narrowed scopes: not connected, the new grant is revoked at Google", async () => {
    const a = await e.user("alice");
    const { id, cb } = await e.connectByo(a, {
      scopeLevel: "write",
      consent: { grantScopes: ["https://www.googleapis.com/auth/drive.readonly"] },
    });
    expect(cb.headers.location).toContain("result=error&reason=scope_insufficient");
    expect(
      (await e.http.api.get(`/api/drive/connections/${id}`, e.as(a))).json().connection.status,
    ).toBe("pending");
    expect(e.fake.revoked.length).toBe(1);
  });

  it("no refresh token: not connected, with a reason", async () => {
    const a = await e.user("alice");
    const { id, cb } = await e.connectByo(a, { consent: { noRefresh: true } });
    expect(cb.headers.location).toContain("reason=no_refresh_token");
    const c = (await e.http.api.get(`/api/drive/connections/${id}`, e.as(a))).json().connection;
    expect(c.status).toBe("pending");
    expect(c.lastErrorCode).toBe("no_refresh_token");
  });

  it("reconnect needs the same Google account unless replacing is confirmed", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    e.fake.account = { email: "someone.else@example.test", permissionId: "perm-2" };
    const mismatch = await e.authorizeAndCallback(a, id);
    expect(mismatch.headers.location).toContain("reason=account_mismatch");
    expect(
      (await e.http.api.get(`/api/drive/connections/${id}`, e.as(a))).json().connection
        .accountEmail,
    ).toBe("listener@example.test");
    const replaced = await e.authorizeAndCallback(a, id, undefined, { replaceAccount: true });
    expect(replaced.headers.location).toBe(`/library/drive/connect?connection=${id}&result=ok`);
    expect(
      (await e.http.api.get(`/api/drive/connections/${id}`, e.as(a))).json().connection
        .accountEmail,
    ).toBe("someone.else@example.test");
    expect(e.http.auditActions()).toContain("drive.reconnect");
  });

  it("a code the fake does not recognise ends as an error redirect, never a crash", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    const auth = (
      await e.http.api.post(`/api/drive/connections/${id}/authorize`, {}, e.as(a))
    ).json().authUrl as string;
    const state = new URL(auth).searchParams.get("state");
    const r = await e.http.api.get(`/api/drive/oauth/callback?code=forged&state=${state}`, e.as(a));
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toContain("result=error&reason=exchange_failed");
  });
});

describe("mode B: service account", () => {
  it("validates the key, proves it with a JWT bearer and never contacts token_uri", async () => {
    const a = await e.user("alice");
    const sa = e.fake.registerServiceAccount();
    for (const [key, reason] of [
      ["{nope", "not_json"],
      [JSON.stringify({ installed: { client_id: "x" } }), "oauth_client_json"],
      [JSON.stringify({ ...sa.key, client_email: "x@gmail.com" }), "bad_email"],
    ] as const) {
      const bad = await e.http.api.post(
        "/api/drive/connections",
        { mode: "service_account", serviceAccountKey: key },
        e.as(a),
      );
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe("invalid_service_account_key");
      expect(bad.json().error.details.reason).toBe(reason);
    }
    const ok = await e.http.api.post(
      "/api/drive/connections",
      {
        mode: "service_account",
        scopeLevel: "read",
        serviceAccountKey: JSON.stringify(sa.key),
        label: "sa",
      },
      e.as(a),
    );
    expect(ok.statusCode).toBe(201);
    const c = ok.json().connection;
    expect(c).toMatchObject({
      mode: "service_account",
      status: "connected",
      saEmail: sa.email,
      accountEmail: null,
    });
    expect(JSON.stringify(ok.json())).not.toContain("PRIVATE KEY");
    expect(e.fake.requests.every((r) => !r.path.includes("evil"))).toBe(true);
    // Only the two fields are kept, sealed.
    const raw = dump("drive_credentials");
    expect(raw).not.toContain("PRIVATE KEY");
    expect(raw).not.toContain("token_uri");
    expect(cred(c.id).client_enc).toMatch(/^v1:/);
    // And the key is usable: the test route mints a token with the JWT bearer grant and calls about.
    expect(
      (await e.http.api.post(`/api/drive/connections/${c.id}/test`, {}, e.as(a))).statusCode,
    ).toBe(200);
  });

  it("a key Google rejects leaves nothing behind", async () => {
    const a = await e.user("alice");
    const sa = e.fake.registerServiceAccount("known@proj-1.iam.gserviceaccount.com");
    const unknown = { ...sa.key, client_email: "other@proj-1.iam.gserviceaccount.com" };
    const r = await e.http.api.post(
      "/api/drive/connections",
      { mode: "service_account", serviceAccountKey: unknown },
      e.as(a),
    );
    expect(r.statusCode).toBe(400);
    expect(r.json().error.details.reason).toBe("key_rejected");
    expect((await e.http.api.get("/api/drive/connections", e.as(a))).json().connections).toEqual(
      [],
    );
    expect(dump("drive_credentials")).toBe("[]");
  });

  it("detects write capability: personal folder is read-only, shared drive is writable", async () => {
    const a = await e.user("alice");
    const sa = e.fake.registerServiceAccount();
    const c = (
      await e.http.api.post(
        "/api/drive/connections",
        { mode: "service_account", scopeLevel: "write", serviceAccountKey: sa.key },
        e.as(a),
      )
    ).json().connection;
    const personal = e.fake.addFolder("Audiobooks");
    const shared = e.fake.addFolder("Shared Audio", { driveId: "sd-1" });
    const p = await e.http.api.post(
      "/api/drive/folders/check",
      { connectionId: c.id, folder: `https://drive.google.com/drive/folders/${personal.id}` },
      e.as(a),
    );
    expect(p.json()).toEqual({
      name: "Audiobooks",
      driveType: "my",
      writable: false,
      writeBlockedReason: "service_account_needs_shared_drive",
      podcastAllowed: false,
    });
    const s = await e.http.api.post(
      "/api/drive/folders/check",
      { connectionId: c.id, folder: shared.id },
      e.as(a),
    );
    expect(s.json()).toEqual({
      name: "Shared Audio",
      driveType: "shared",
      writable: true,
      writeBlockedReason: null,
      podcastAllowed: true,
    });
  });
});

describe("mode C: the server-wide app", () => {
  it("uses the server client, forbids client fields, creates the SoundBucket folder once", async () => {
    const a = await e.user("alice");
    const bad = await e.http.api.post(
      "/api/drive/connections",
      { mode: "server", clientId: "x", clientSecret: "y" },
      e.as(a),
    );
    expect(bad.statusCode).toBe(400);
    const created = await e.http.api.post(
      "/api/drive/connections",
      { mode: "server", scopeLevel: "write" },
      e.as(a),
    );
    const c = created.json();
    expect(c.connection.scopeLevel).toBe("file"); // the request's value is ignored
    expect(c.connection.scopes).toEqual(["drive.file"]); // says what will be requested, by name
    const id = c.connection.id as string;
    const cb = await e.authorizeAndCallback(a, id);
    const q = new URL(cb.authUrl).searchParams;
    expect(q.get("client_id")).toBe(SERVER_CLIENT_ID);
    expect(q.get("scope")).toBe("https://www.googleapis.com/auth/drive.file");
    expect(cb.headers.location).toBe(`/library/drive/connect?connection=${id}&result=ok`);
    const roots = () => [...e.fake.files.values()].filter((f) => f.appProperties.sb_root === "1");
    expect(roots()).toHaveLength(1);
    expect(roots()[0]?.name).toBe("SoundBucket");
    // Reconnect reuses it: no duplicate.
    await e.authorizeAndCallback(a, id);
    expect(roots()).toHaveLength(1);
    // The server secret is not in the DB in clear, and mode C stores no client material at all.
    expect(dump("drive_credentials")).not.toContain(SERVER_CLIENT_SECRET);
    expect(cred(id).client_enc).toBeNull();
  });

  it("with drive.file, files the app did not create are invisible", async () => {
    const a = await e.user("alice");
    const id = (await e.http.api.post("/api/drive/connections", { mode: "server" }, e.as(a))).json()
      .connection.id as string;
    await e.authorizeAndCallback(a, id);
    const uiMade = e.fake.addFolder("Music from the Drive website");
    const appMade = e.fake.addFolder("Made by SoundBucket", {
      createdByClient: SERVER_CLIENT_ID,
      appProperties: { sb_root: "1" },
    });
    // Visible to the app but not marked as the folder SoundBucket created for a library: refused.
    const appOther = e.fake.addFolder("Created by the app, not as a root", {
      createdByClient: SERVER_CLIENT_ID,
    });
    const notRoot = await e.http.api.post(
      "/api/drive/folders/check",
      { connectionId: id, folder: appOther.id },
      e.as(a),
    );
    expect(notRoot.statusCode).toBe(400);
    expect(notRoot.json().error.code).toBe("drive_folder_invalid");
    const hidden = await e.http.api.post(
      "/api/drive/folders/check",
      { connectionId: id, folder: uiMade.id },
      e.as(a),
    );
    expect(hidden.statusCode).toBe(400);
    expect(hidden.json().error.code).toBe("drive_folder_invalid");
    const visible = await e.http.api.post(
      "/api/drive/folders/check",
      { connectionId: id, folder: appMade.id },
      e.as(a),
    );
    expect(visible.statusCode).toBe(200);
    expect(visible.json().writable).toBe(true);
  });

  it("is only offered when the server has the client configured", async () => {
    const x = await makeDriveEnv({
      config: { modes: ["byo", "server"], clientId: undefined, clientSecret: undefined },
    });
    const u = await x.user("alice");
    expect((await x.http.api.get("/api/drive/status", x.as(u))).json().modes).toEqual(["byo"]);
    await x.cleanup();
  });
});

describe("folder preview", () => {
  it("refuses the alias root, the My Drive root, non-folders, trashed and invalid input", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    const post = (folder: string) =>
      e.http.api.post("/api/drive/folders/check", { connectionId: id, folder }, e.as(a));
    const callsBefore = e.fake.requests.length;
    expect((await post("root")).json().error.code).toBe("drive_folder_not_allowed");
    expect(e.fake.requests.length).toBe(callsBefore); // refused before any call
    expect((await post(e.fake.myDriveRoot)).json().error.code).toBe("drive_folder_not_allowed");
    expect((await post("not a folder!")).json().error.code).toBe("drive_folder_invalid");
    const file = e.fake.addFile("a.mp3", "x");
    expect((await post(file.id)).json().error.code).toBe("drive_folder_invalid");
    const trashed = e.fake.addFolder("Old", { trashed: true });
    expect((await post(trashed.id)).json().error.code).toBe("drive_folder_invalid");
    expect((await post("NoSuchFolderId123")).json().error.code).toBe("drive_folder_invalid");
    const ok = e.fake.addFolder("Books");
    expect(
      (await post(`https://drive.google.com/drive/folders/${ok.id}?usp=sharing`)).json(),
    ).toEqual({
      name: "Books",
      driveType: "my",
      writable: false,
      writeBlockedReason: "read_only_scope",
      podcastAllowed: false,
    });
  });
});

describe("revocation and disconnect", () => {
  it("invalid_grant marks needs_reconnect, then reconnecting recovers", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    e.fake.revokeAllRefreshTokens();
    const t = await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(a));
    expect(t.statusCode).toBe(409);
    expect(t.json().error.code).toBe("drive_needs_reconnect");
    expect(t.json().error.details.reason).toBe("grant_revoked");
    const c = (await e.http.api.get(`/api/drive/connections/${id}`, e.as(a))).json().connection;
    expect(c).toMatchObject({ status: "needs_reconnect", statusDetail: "grant_revoked" });
    // Further use is refused without touching Google.
    const calls = e.fake.requests.length;
    expect(
      (await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(a))).statusCode,
    ).toBe(409);
    expect(e.fake.requests.length).toBe(calls);

    const again = await e.authorizeAndCallback(a, id);
    expect(again.headers.location).toBe(`/library/drive/connect?connection=${id}&result=ok`);
    expect(
      (await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(a))).statusCode,
    ).toBe(200);
  });

  it("an invalid client (deleted app) maps to needs_reconnect detail client", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    e.fake.faults.push({ match: /POST \/token/, status: 401, body: { error: "deleted_client" } });
    const t = await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(a));
    expect(t.json().error.details.reason).toBe("client");
    expect(cred(id).status_detail).toBe("client");
  });

  it("an expired access token is refreshed once and the call retried", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(a)); // caches a token
    e.fake.expireAccessTokens();
    const tokens = e.fake.count("POST", /\/token$/);
    expect(
      (await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(a))).statusCode,
    ).toBe(200);
    expect(e.fake.count("POST", /\/token$/) - tokens).toBe(1);
  });

  it("lists each library's Drive folder id on the connection, to its owner and admins only", async () => {
    const a = await e.user("alice");
    const b = await e.user("bob");
    const root = await e.user("root", { admin: true });
    const { id } = await e.connectByo(a);
    const lib = addLibrary(a.account.id, id, "Sermons Lib");
    e.http.opened.sqlite
      .prepare("UPDATE libraries SET storage_config_json = ? WHERE id = ?")
      .run(JSON.stringify({ rootId: "folderRoot123", rootName: "Top" }), lib);
    addLibrary(a.account.id, id, "No Config");
    const own = (await e.http.api.get(`/api/drive/connections/${id}`, e.as(a))).json().connection;
    expect(own.libraries).toEqual(
      expect.arrayContaining([
        { id: lib, name: "Sermons Lib", rootId: "folderRoot123" },
        { id: "lib-No Config", name: "No Config" },
      ]),
    );
    const listed = (await e.http.api.get("/api/drive/connections", e.as(a))).json().connections;
    expect(listed[0].libraries.find((l: { id: string }) => l.id === lib).rootId).toBe(
      "folderRoot123",
    );
    // Another user cannot read the connection at all.
    expect((await e.http.api.get(`/api/drive/connections/${id}`, e.as(b))).statusCode).toBe(404);
    expect((await e.http.api.get("/api/drive/connections", e.as(b))).json().connections).toEqual(
      [],
    );
    // An admin sees it through the all-users list.
    const all = (await e.http.api.get("/api/drive/connections?all=1", e.as(root))).json()
      .connections;
    expect(
      all
        .find((c: { id: string }) => c.id === id)
        .libraries.map((l: { rootId?: string }) => l.rootId),
    ).toContain("folderRoot123");
  });

  it("disconnect revokes, nulls the columns, keeps libraries and lists who is affected", async () => {
    const a = await e.user("alice");
    const b = await e.user("bob");
    const { id } = await e.connectByo(a);
    const lib = addLibrary(a.account.id, id);
    e.http.opened.sqlite
      .prepare(
        "INSERT INTO library_grants (library_id, user_id, role, can_download, can_upload, created_at) VALUES (?, ?, 'listener', 1, 0, 1)",
      )
      .run(lib, b.account.id);
    const refresh = e.fake.issuedSecrets.find((s) => s.startsWith("1//"));
    const r = await e.http.api.delete(`/api/drive/connections/${id}`, e.as(a));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      revoked: true,
      affectedLibraries: [{ id: lib, name: "Drive Books" }],
      affectedGrantees: [{ username: "bob" }],
    });
    expect(e.fake.revoked).toContain(refresh);
    expect(cred(id)).toMatchObject({ client_enc: null, refresh_enc: null, status: "revoked" });
    expect(
      e.http.opened.sqlite.prepare("SELECT count(*) AS n FROM libraries WHERE id = ?").get(lib),
    ).toEqual({ n: 1 });
    expect(
      e.http.opened.sqlite.prepare("SELECT credential_id FROM libraries WHERE id = ?").get(lib),
    ).toEqual({ credential_id: id });
    expect(e.http.auditActions()).toContain("drive.disconnect");
    // A revoked own-client connection cannot be re-authorised: the client secret is gone.
    const re = await e.http.api.post(`/api/drive/connections/${id}/authorize`, {}, e.as(a));
    expect(re.statusCode).toBe(409);
    expect(re.json().error.code).toBe("drive_revoked");
  });

  it("disconnect still works when Drive is switched off, and an admin may do it with its own audit", async () => {
    const a = await e.user("alice");
    const root = await e.user("root", { admin: true });
    const { id } = await e.connectByo(a);
    const off = driveSettings({ enabled: false });
    Object.assign(e.drive.config, off);
    const r = await e.http.api.delete(`/api/drive/connections/${id}`, e.as(root));
    expect(r.statusCode).toBe(200);
    expect(e.http.auditActions()).toContain("drive.disconnect_admin");
    // No library used it, so the row is gone rather than left revoked.
    expect(cred(id)).toBeUndefined();
  });

  it("disconnecting a connection no library uses deletes it, so it leaves the list", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    const refresh = e.fake.issuedSecrets.find((s) => s.startsWith("1//"));
    const r = await e.http.api.delete(`/api/drive/connections/${id}`, e.as(a));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ revoked: true, affectedLibraries: [], affectedGrantees: [] });
    expect(e.fake.revoked).toContain(refresh);
    expect(cred(id)).toBeUndefined();
    const list = (await e.http.api.get("/api/drive/connections", e.as(a))).json().connections;
    expect(list.map((c: { id: string }) => c.id)).not.toContain(id);
    expect((await e.http.api.get(`/api/drive/connections/${id}`, e.as(a))).statusCode).toBe(404);
    // Deleting it again is a 404, not a crash.
    expect((await e.http.api.delete(`/api/drive/connections/${id}`, e.as(a))).statusCode).toBe(404);
  });
});

describe("rename", () => {
  it("renames (trimmed), keeps the audit free of the label, works when revoked or Drive is off", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    addLibrary(a.account.id, id);
    const r = await e.http.api.patch(
      `/api/drive/connections/${id}`,
      { label: "  Work Drive  " },
      e.as(a),
    );
    expect(r.statusCode).toBe(200);
    expect(r.json().connection).toMatchObject({ id, label: "Work Drive" });
    expect(e.http.auditActions()).toContain("drive.rename");
    expect(dump("audit_events")).not.toContain("Work Drive");
    await e.http.api.delete(`/api/drive/connections/${id}`, e.as(a));
    expect(cred(id)).toMatchObject({ status: "revoked" });
    Object.assign(e.drive.config, driveSettings({ enabled: false }));
    const r2 = await e.http.api.patch(`/api/drive/connections/${id}`, { label: "Old" }, e.as(a));
    expect(r2.statusCode).toBe(200);
    expect(r2.json().connection).toMatchObject({ label: "Old", status: "revoked" });
  });

  it("rejects an empty, blank or over-long label with 400", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    for (const label of ["", "   ", "x".repeat(201), 5]) {
      const r = await e.http.api.patch(`/api/drive/connections/${id}`, { label }, e.as(a));
      expect(r.statusCode).toBe(400);
    }
    expect(cred(id)).toMatchObject({ label: "mine" });
  });

  it("is 404 for another user and for a missing id; an admin may rename", async () => {
    const a = await e.user("alice");
    const b = await e.user("bob");
    const root = await e.user("root", { admin: true });
    const { id } = await e.connectByo(a);
    const other = await e.http.api.patch(`/api/drive/connections/${id}`, { label: "x" }, e.as(b));
    expect(other.statusCode).toBe(404);
    const gone = await e.http.api.patch(`/api/drive/connections/nope`, { label: "x" }, e.as(a));
    expect(gone.statusCode).toBe(404);
    expect(cred(id)).toMatchObject({ label: "mine" });
    const adm = await e.http.api.patch(
      `/api/drive/connections/${id}`,
      { label: "Fixed" },
      e.as(root),
    );
    expect(adm.statusCode).toBe(200);
    expect(cred(id)).toMatchObject({ label: "Fixed" });
  });
});

describe("owner and all=1", () => {
  it("every connection carries its owner; all=1 is admin only and lists other users' connections", async () => {
    const a = await e.user("alice");
    const b = await e.user("bob");
    const root = await e.user("root", { admin: true });
    const { id: aid } = await e.connectByo(a);
    const { id: bid } = await e.connectByo(b);
    const own = (await e.http.api.get("/api/drive/connections", e.as(a))).json().connections;
    expect(own).toHaveLength(1);
    expect(own[0].owner).toEqual({ id: a.account.id, username: "alice" });
    const denied = await e.http.api.get("/api/drive/connections?all=1", e.as(a));
    expect(denied.statusCode).toBe(403);
    const all = await e.http.api.get("/api/drive/connections?all=1", e.as(root));
    expect(all.statusCode).toBe(200);
    const rows = all.json().connections as { id: string; owner: { username: string } }[];
    expect(rows.map((r) => [r.id, r.owner.username]).sort()).toEqual(
      [
        [aid, "alice"],
        [bid, "bob"],
      ].sort(),
    );
    // Without all=1 an admin still sees only their own.
    expect((await e.http.api.get("/api/drive/connections", e.as(root))).json().connections).toEqual(
      [],
    );
  });
});

describe("isolation", () => {
  it("a user can never reach another user's connection: 404 everywhere", async () => {
    const a = await e.user("alice");
    const b = await e.user("bob");
    const { id } = await e.connectByo(a);
    const ids = [
      ["GET", `/api/drive/connections/${id}`],
      ["POST", `/api/drive/connections/${id}/authorize`],
      ["POST", `/api/drive/connections/${id}/test`],
      ["DELETE", `/api/drive/connections/${id}`],
    ] as const;
    for (const [m, url] of ids) {
      const r = await (m === "GET"
        ? e.http.api.get(url, e.as(b))
        : m === "DELETE"
          ? e.http.api.delete(url, e.as(b))
          : e.http.api.post(url, {}, e.as(b)));
      expect(r.statusCode, `${m} ${url}`).toBe(404);
    }
    const chk = await e.http.api.post(
      "/api/drive/folders/check",
      { connectionId: id, folder: "SomeFolderId12345" },
      e.as(b),
    );
    expect(chk.statusCode).toBe(404);
    expect((await e.http.api.get("/api/drive/connections", e.as(b))).json().connections).toEqual(
      [],
    );
    expect(cred(id).status).toBe("connected");
  });

  it("resolves a library's credential only for its owner (rule 4)", async () => {
    const a = await e.user("alice");
    const b = await e.user("bob");
    const { id } = await e.connectByo(a);
    expect(e.drive.credentials.forOwner(id, a.account.id).id).toBe(id);
    expect(() => e.drive.credentials.forOwner(id, b.account.id)).toThrow(
      CredentialUnavailableError,
    );
    expect(() => e.drive.credentials.forOwner(null, a.account.id)).toThrow(
      CredentialUnavailableError,
    );
    expect(() => e.drive.credentials.forOwner("nope", a.account.id)).toThrow(
      CredentialUnavailableError,
    );
  });

  it("an edited row cannot be decrypted in another user's context", async () => {
    const a = await e.user("alice");
    const b = await e.user("bob");
    const { id } = await e.connectByo(a);
    e.http.opened.sqlite
      .prepare("UPDATE drive_credentials SET user_id = ? WHERE id = ?")
      .run(b.account.id, id);
    const t = await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(b));
    expect(t.statusCode).toBe(409);
    expect(t.json().error.details.reason).toBe("secret_key_changed");
    expect(cred(id)).toMatchObject({
      status: "needs_reconnect",
      status_detail: "secret_key_changed",
    });
  });

  it("swapped ciphertext fields fail to open", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    e.http.opened.sqlite
      .prepare(
        "UPDATE drive_credentials SET client_enc = refresh_enc, refresh_enc = client_enc WHERE id = ?",
      )
      .run(id);
    const t = await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(a));
    expect(t.statusCode).toBe(409);
    expect(cred(id).status).toBe("needs_reconnect");
  });

  it("a different SB_SECRET_KEY disconnects credentials without crashing anything", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    const other = createSecrets("a-completely-different-secret-key-0123456789");
    const drive2 = createDrive({
      db: e.http.opened.db,
      config: driveSettings(),
      secrets: other,
      metrics: e.http.metrics,
      logger: e.http.app.log,
      version: "test",
      endpoints: e.fake.endpoints,
      sleep: async () => undefined,
    });
    await expect(drive2.credentials.withAccessToken(id, async (t) => t)).rejects.toMatchObject({
      kind: "grant_revoked",
      reason: "secret_key_changed",
    });
    expect(cred(id)).toMatchObject({
      status: "needs_reconnect",
      status_detail: "secret_key_changed",
    });
    // TOTP and recovery codes use other labels and are untouched.
    expect(e.http.svc.secrets.decrypt(e.http.svc.secrets.encrypt("totp", "u"), "u")).toBe("totp");
    // The owner is told what to do.
    const view = (await e.http.api.get(`/api/drive/connections/${id}`, e.as(a))).json().connection;
    expect(view).toMatchObject({ status: "needs_reconnect", statusDetail: "secret_key_changed" });
  });
});

describe("secrets never leak (rule 2)", () => {
  it("a sentinel sweep over logs, metrics, audit rows, the DB and every response finds nothing", async () => {
    const a = await e.user("alice");
    const root = await e.user("root", { admin: true });
    const bodies: string[] = [];
    const rec = <T extends { body: string; headers: Record<string, unknown> }>(r: T): T => {
      bodies.push(r.body, JSON.stringify(r.headers));
      return r;
    };
    const sa = e.fake.registerServiceAccount();

    // Mode A, with an upstream failure in the middle (error paths log too).
    const { id } = await e.connectByo(a, { scopeLevel: "write" });
    e.fake.faults.push({
      match: /GET \/drive\/v3\/about/,
      status: 500,
      body: { error: { message: "boom ya29.LEAK-FROM-GOOGLE" } },
      times: 10,
    });
    rec(await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(a)));
    e.fake.faults.length = 0;
    rec(await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(a)));
    rec(await e.http.api.get("/api/drive/connections", e.as(a)));
    rec(await e.http.api.get("/api/drive/status", e.as(a)));
    rec(await e.http.api.get("/api/me", e.as(a)));
    // Mode B and C.
    rec(
      await e.http.api.post(
        "/api/drive/connections",
        { mode: "service_account", serviceAccountKey: JSON.stringify(sa.key) },
        e.as(a),
      ),
    );
    const c = rec(await e.http.api.post("/api/drive/connections", { mode: "server" }, e.as(a)));
    rec(await e.authorizeAndCallback(a, c.json().connection.id));
    // Bad paths: forged state, denied.
    rec(
      await e.http.api.get(
        "/api/drive/oauth/callback?code=forged-code-SENTINEL&state=forged-state-SENTINEL",
        e.as(a),
      ),
    );
    // Admin view of users and audit.
    rec(await e.http.api.get("/api/admin/users", e.as(root)));
    rec(await e.http.api.delete(`/api/drive/connections/${id}`, e.as(a)));

    const secrets = [
      USER_CLIENT_SECRET,
      SERVER_CLIENT_SECRET,
      "PRIVATE KEY",
      "forged-code-SENTINEL",
      "forged-state-SENTINEL",
      "LEAK-FROM-GOOGLE",
      ...e.fake.issuedSecrets,
    ];
    const logs = JSON.stringify(e.http.logs);
    const metrics = await e.http.metrics.registry.metrics();
    const audit = JSON.stringify(e.http.opened.sqlite.prepare("SELECT * FROM audit_events").all());
    const states = dump("drive_oauth_states");
    const creds = dump("drive_credentials");
    for (const secret of secrets) {
      for (const [name, text] of Object.entries({
        logs,
        metrics,
        audit,
        states,
        creds,
        responses: bodies.join("\n"),
      })) {
        expect(text.includes(secret), `${name} contains a secret`).toBe(false);
      }
    }
    // No account permission id or Google URL in any response.
    const all = bodies.join("\n");
    expect(all).not.toContain("perm-1");
    expect(all).not.toMatch(/googleapis\.com|127\.0\.0\.1/);
    // And the OAuth state values of this server's flows are in no log, metric or audit row either.
    expect(logs).not.toMatch(/code_challenge|oauth\/callback\?code/);
  });

  it("every Drive route answers with Cache-Control: no-store", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    const urls: [string, string, unknown?][] = [
      ["GET", "/api/drive/status"],
      ["GET", "/api/drive/connections"],
      ["GET", `/api/drive/connections/${id}`],
      ["POST", `/api/drive/connections/${id}/test`, {}],
      ["POST", `/api/drive/connections/${id}/authorize`, {}],
      ["GET", "/api/drive/oauth/callback?state=x"],
      ["POST", "/api/drive/folders/check", { connectionId: id, folder: "root" }],
    ];
    for (const [m, u, body] of urls) {
      const r =
        m === "GET" ? await e.http.api.get(u, e.as(a)) : await e.http.api.post(u, body, e.as(a));
      expect(r.headers["cache-control"], `${m} ${u}`).toBe("no-store");
    }
    expect(
      (await e.http.api.delete(`/api/drive/connections/${id}`, e.as(a))).headers["cache-control"],
    ).toBe("no-store");
  });
});

describe("OAuth for the native app (client: app)", () => {
  type S = Awaited<ReturnType<DriveEnv["user"]>>;
  const appAuthorize = async (s: S, id: string, body: Record<string, unknown> = {}) => {
    const r = await e.http.api.post(
      `/api/drive/connections/${id}/authorize`,
      { client: "app", ...body },
      e.as(s),
    );
    expect(r.statusCode).toBe(200);
    return r.json().authUrl as string;
  };
  const createByo = async (s: S) => {
    const created = await e.http.api.post(
      "/api/drive/connections",
      {
        mode: "byo",
        label: "mine",
        scopeLevel: "read",
        clientId: "user-app-654321.apps.googleusercontent.com",
        clientSecret: USER_CLIENT_SECRET,
      },
      e.as(s),
    );
    expect(created.statusCode).toBe(201);
    return created.json().connection.id as string;
  };
  /** Consent at the fake, then the callback in a browser tab (no session unless given). */
  const appCallback = async (
    authUrl: string,
    o: { consent?: Parameters<DriveEnv["fake"]["consent"]>[1]; call?: object } = {},
  ) => {
    const visit = e.fake.consent(authUrl, o.consent);
    const cb = await e.http.api.get(`/api/drive/oauth/callback?${visit.callbackQuery}`, o.call);
    const loc = String(cb.headers.location ?? "");
    const confirm = loc ? new URL(loc).searchParams.get("confirm") : null;
    return { cb, visit, loc, confirm };
  };
  const confirmAs = (id: string, code: string, call: object) =>
    e.http.api.post(`/api/drive/connections/${id}/confirm`, { code }, call as never);
  const auditRows = () =>
    e.http.opened.sqlite
      .prepare(
        "SELECT action, actor_user_id, details_json AS details FROM audit_events ORDER BY id",
      )
      .all() as { action: string; actor_user_id: string | null; details: string | null }[];
  const status = async (s: S, id: string) =>
    (await e.http.api.get(`/api/drive/connections/${id}`, e.as(s))).json().connection;

  it("with App Links configured, the app returns via the verified https link", async () => {
    await e.cleanup();
    e = await makeDriveEnv({ androidCertSha256: [`${"AB:".repeat(31)}CD`] });
    const a = await e.user("alice");
    const id = await createByo(a);
    const { cb, loc, confirm } = await appCallback(await appAuthorize(a, id));
    expect(cb.statusCode).toBe(302);
    expect(loc).toBe(
      `${PUBLIC_URL}/app/drive/connected?connection=${id}&result=pending&confirm=${confirm}`,
    );
    const { token } = await e.http.loginDevice(a.account);
    const ok = await confirmAs(id, String(confirm), { bearer: token });
    expect(ok.statusCode).toBe(200);
  });

  it("happy path: the callback parks the grant; the owner's confirm connects it", async () => {
    const a = await e.user("alice");
    const id = await createByo(a);
    // The Custom Tab has no SoundBucket session.
    const { cb, visit, loc, confirm } = await appCallback(await appAuthorize(a, id));
    expect(cb.statusCode).toBe(302);
    expect(confirm).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loc).toBe(
      `soundbucket://drive/connected?connection=${id}&result=pending&confirm=${confirm}`,
    );
    expect(loc).not.toContain(String(visit.code));
    expect(loc).not.toContain(visit.state);
    for (const secret of e.fake.issuedSecrets) expect(loc).not.toContain(secret);
    expect(cb.headers["set-cookie"]).toBeUndefined();
    expect(cb.headers["cache-control"]).toBe("no-store");
    // Nothing is usable yet: the credential holds no token, the grant is sealed and keyed by a hash.
    expect(cred(id).refresh_enc).toBeNull();
    expect((await status(a, id)).status).toBe("pending");
    const pending = dump("drive_oauth_pending");
    expect(pending).not.toContain(String(confirm));
    for (const secret of e.fake.issuedSecrets) expect(pending).not.toContain(secret);
    expect(auditRows().some((r) => r.action === "drive.connect")).toBe(false);

    const { token } = await e.http.loginDevice(a.account);
    const ok = await confirmAs(id, String(confirm), { bearer: token });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
    expect(ok.json()).toMatchObject({
      result: "ok",
      reconnected: false,
      replacedAccount: false,
      connection: { id, status: "connected", accountEmail: "listener@example.test" },
    });
    expect(cred(id).refresh_enc).toMatch(/^v1:/);
    expect(dump("drive_oauth_pending")).toBe("[]");
    const row = auditRows().find((r) => r.action === "drive.connect");
    expect(row?.actor_user_id).toBe(a.account.id);
    expect(JSON.parse(row?.details ?? "{}")).toEqual({ replacedAccount: false, client: "app" });
    // Usable now.
    expect(
      (await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(a))).statusCode,
    ).toBe(200);
    expect(e.fake.revoked).toEqual([]);
  });

  it("attack: someone else consents to the owner's link; the owner never gets the code", async () => {
    const attacker = await e.user("mallory");
    const id = await createByo(attacker);
    // The attacker sends their authUrl to a victim, who consents with their own Google account in
    // a browser with no SoundBucket session. The confirm code lands in the victim's browser only.
    const victim = { email: "victim@example.test", permissionId: "perm-victim" };
    const { cb, confirm } = await appCallback(await appAuthorize(attacker, id), {
      consent: { account: victim },
    });
    expect(cb.statusCode).toBe(302);
    expect(confirm).toBeTruthy();
    // The attacker's guesses (or codes from their own other flows) do not work.
    // The near-miss swaps the last character for a different one (a fixed "A" equals the real code 1 in 64).
    const code = String(confirm);
    const nearMiss = `${code.slice(0, 42)}${code.endsWith("A") ? "B" : "A"}`;
    for (const guess of ["x", "a".repeat(43), nearMiss]) {
      const r = await confirmAs(id, guess, e.as(attacker));
      expect(r.statusCode, guess).toBe(400);
      expect(r.json().error.code).toBe("oauth_confirm_invalid");
    }
    // The victim's Drive never becomes usable through the attacker's connection.
    const view = await status(attacker, id);
    expect(view).toMatchObject({ status: "pending", accountEmail: null });
    expect(cred(id).refresh_enc).toBeNull();
    const t = await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(attacker));
    expect(t.statusCode).toBe(409);
    expect(JSON.stringify(t.json())).not.toContain("victim");
    // The victim, if they are a member too, cannot confirm it into the attacker's connection either.
    const v = await e.user("victim");
    expect((await confirmAs(id, String(confirm), e.as(v))).json().error.code).toBe(
      "oauth_confirm_invalid",
    );
    // That attempt burned the grant; it was a first connect, so it is revoked at Google.
    expect(dump("drive_oauth_pending")).toBe("[]");
    expect(e.fake.revoked).toHaveLength(1);
    expect((await confirmAs(id, String(confirm), e.as(attacker))).statusCode).toBe(400);
    expect(cred(id).refresh_enc).toBeNull();
  });

  it("an unconfirmed grant expires: confirm fails, the housekeeping deletes and revokes it", async () => {
    const a = await e.user("alice");
    const id = await createByo(a);
    const first = await appCallback(await appAuthorize(a, id));
    e.http.opened.sqlite.prepare("UPDATE drive_oauth_pending SET expires_at = 1").run();
    const late = await confirmAs(id, String(first.confirm), e.as(a));
    expect(late.statusCode).toBe(400);
    expect(late.json().error.code).toBe("oauth_confirm_invalid");
    expect(e.fake.revoked).toHaveLength(1);
    expect(cred(id).refresh_enc).toBeNull();

    // Never confirmed at all: the hourly janitor removes it.
    await appCallback(await appAuthorize(a, id));
    expect(JSON.parse(dump("drive_oauth_pending"))).toHaveLength(1);
    e.http.opened.sqlite.prepare("UPDATE drive_oauth_pending SET expires_at = 1").run();
    expect(await e.drive.sweepPending()).toBe(1);
    expect(dump("drive_oauth_pending")).toBe("[]");
    expect(e.fake.revoked).toHaveLength(2);
    expect((await status(a, id)).status).toBe("pending");
  });

  it("refuses a replayed code, another user, and another connection", async () => {
    const a = await e.user("alice");
    const b = await e.user("bob");
    const id = await createByo(a);
    const other = await createByo(a);
    const ok = await appCallback(await appAuthorize(a, id));
    expect((await confirmAs(id, String(ok.confirm), e.as(a))).json().result).toBe("ok");
    const replay = await confirmAs(id, String(ok.confirm), e.as(a));
    expect(replay.statusCode).toBe(400);
    expect(replay.json().error.code).toBe("oauth_confirm_invalid");

    // Bob holds Alice's code: refused, and the grant is gone (reconnect: not revoked at Google,
    // which would also kill Alice's stored grant).
    const second = await appCallback(await appAuthorize(a, id));
    const asBob = await confirmAs(id, String(second.confirm), e.as(b));
    expect(asBob.statusCode).toBe(400);
    expect(asBob.json().error.code).toBe("oauth_confirm_invalid");
    expect((await confirmAs(id, String(second.confirm), e.as(a))).statusCode).toBe(400);
    expect(e.fake.revoked).toEqual([]);
    expect((await status(a, id)).status).toBe("connected");

    // The code of one connection does not confirm another.
    const third = await appCallback(await appAuthorize(a, other));
    const wrongId = await confirmAs(id, String(third.confirm), e.as(a));
    expect(wrongId.json().error.code).toBe("oauth_confirm_invalid");
    expect((await status(a, other)).status).toBe("pending");
    expect((await confirmAs(id, "nope", {})).statusCode).toBe(401);
  });

  it("confirm handles a reconnect like the web callback (account check, replaceAccount, audit)", async () => {
    const a = await e.user("alice");
    const id = await createByo(a);
    const c1 = await appCallback(await appAuthorize(a, id));
    await confirmAs(id, String(c1.confirm), e.as(a));
    e.fake.account = { email: "someone.else@example.test", permissionId: "perm-2" };
    // Mismatch without replaceAccount: refused at the callback already, no confirm code.
    const mismatch = await appCallback(await appAuthorize(a, id));
    expect(mismatch.loc).toBe(
      `soundbucket://drive/connected?connection=${id}&result=error&reason=account_mismatch`,
    );
    expect(mismatch.confirm).toBeNull();
    const replaced = await appCallback(await appAuthorize(a, id, { replaceAccount: true }));
    const r = await confirmAs(id, String(replaced.confirm), e.as(a));
    expect(r.json()).toMatchObject({
      result: "ok",
      reconnected: true,
      replacedAccount: true,
      connection: { accountEmail: "someone.else@example.test" },
    });
    const audit = auditRows().find((x) => x.action === "drive.reconnect");
    expect(JSON.parse(audit?.details ?? "{}")).toEqual({ replacedAccount: true, client: "app" });
  });

  it("failures go to the app without a confirm code; own sessions are fine at the callback", async () => {
    const a = await e.user("alice");
    const id = await createByo(a);
    const denied = await appCallback(await appAuthorize(a, id), { consent: { deny: true } });
    expect(denied.loc).toBe(
      `soundbucket://drive/connected?connection=${id}&result=denied&reason=oauth_denied`,
    );
    const noRefresh = await appCallback(await appAuthorize(a, id), {
      consent: { noRefresh: true },
    });
    expect(noRefresh.loc).toBe(
      `soundbucket://drive/connected?connection=${id}&result=error&reason=no_refresh_token`,
    );
    const failed = auditRows().find((r) => r.action === "drive.credential_failed");
    expect(failed?.actor_user_id).toBe(a.account.id);
    expect(JSON.parse(failed?.details ?? "{}")).toEqual({
      reason: "no_refresh_token",
      client: "app",
    });
    const withCookie = await appCallback(await appAuthorize(a, id), { call: e.as(a) });
    expect(withCookie.cb.statusCode).toBe(302);
    expect(withCookie.confirm).toBeTruthy();
    const { token } = await e.http.loginDevice(a.account);
    const withBearer = await appCallback(await appAuthorize(a, id), { call: { bearer: token } });
    expect(withBearer.confirm).toBeTruthy();
    // A newer attempt replaces the older pending grant.
    expect(JSON.parse(dump("drive_oauth_pending"))).toHaveLength(1);
    expect((await confirmAs(id, String(withCookie.confirm), e.as(a))).statusCode).toBe(400);
    expect((await confirmAs(id, String(withBearer.confirm), e.as(a))).json().result).toBe("ok");
  });

  it("refuses a replayed or expired state", async () => {
    const a = await e.user("alice");
    const id = await createByo(a);
    const visit = e.fake.consent(await appAuthorize(a, id));
    expect(
      (await e.http.api.get(`/api/drive/oauth/callback?${visit.callbackQuery}`)).statusCode,
    ).toBe(302);
    const replay = await e.http.api.get(`/api/drive/oauth/callback?${visit.callbackQuery}`);
    expect(replay.statusCode).toBe(400);
    expect(replay.json().error.code).toBe("oauth_state_invalid");
    expect(replay.headers.location).toBeUndefined();

    const late = e.fake.consent(await appAuthorize(a, id));
    e.http.opened.sqlite.prepare("UPDATE drive_oauth_states SET expires_at = 1").run();
    const expired = await e.http.api.get(`/api/drive/oauth/callback?${late.callbackQuery}`);
    expect(expired.statusCode).toBe(400);
    expect(expired.json().error.code).toBe("oauth_state_invalid");
    expect(dump("drive_oauth_states")).toBe("[]");
  });

  it("refuses another user's session at the callback (cookie or bearer) and burns the state", async () => {
    const a = await e.user("alice");
    const b = await e.user("bob");
    const id = await createByo(a);
    const before = e.fake.count("POST", /\/token$/);
    const v1 = e.fake.consent(await appAuthorize(a, id));
    const asBob = await e.http.api.get(`/api/drive/oauth/callback?${v1.callbackQuery}`, e.as(b));
    expect(asBob.statusCode).toBe(400);
    expect(asBob.json().error.code).toBe("oauth_state_invalid");
    expect(
      (await e.http.api.get(`/api/drive/oauth/callback?${v1.callbackQuery}`)).json().error.code,
    ).toBe("oauth_state_invalid");
    const { token } = await e.http.loginDevice(b.account);
    const v2 = e.fake.consent(await appAuthorize(a, id));
    const bearerBob = await e.http.api.get(`/api/drive/oauth/callback?${v2.callbackQuery}`, {
      bearer: token,
    });
    expect(bearerBob.json().error.code).toBe("oauth_state_invalid");
    expect(e.fake.count("POST", /\/token$/)).toBe(before);
    expect((await status(a, id)).status).toBe("pending");
  });

  it("refuses the state of a user who was disabled or lost Drive access meanwhile", async () => {
    const a = await e.user("alice");
    const id = await createByo(a);
    const visit = e.fake.consent(await appAuthorize(a, id));
    e.http.opened.sqlite.prepare("UPDATE users SET disabled_at = 1 WHERE id = ?").run(a.account.id);
    const r = await e.http.api.get(`/api/drive/oauth/callback?${visit.callbackQuery}`);
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe("oauth_state_invalid");

    const c = await e.user("carol");
    const cid = await createByo(c);
    const v2 = await appCallback(await appAuthorize(c, cid));
    e.http.svc.users.update(c.account.id, { canUseDrive: false });
    // Lost access between callback and confirm: refused, grant discarded.
    const off = await confirmAs(cid, String(v2.confirm), e.as(c));
    expect(off.statusCode).toBe(403);
    expect(off.json().error.code).toBe("drive_not_allowed");
    expect(dump("drive_oauth_pending")).toBe("[]");
  });

  it("validates client, and the default (web) keeps the web redirect", async () => {
    const a = await e.user("alice");
    const id = await createByo(a);
    const bad = await e.http.api.post(
      `/api/drive/connections/${id}/authorize`,
      { client: "ios" },
      e.as(a),
    );
    expect(bad.statusCode).toBe(400);
    const web = await e.authorizeAndCallback(a, id, undefined, { client: "web" });
    expect(web.headers.location).toBe(`/library/drive/connect?connection=${id}&result=ok`);
    const dflt = await e.authorizeAndCallback(a, id);
    expect(dflt.headers.location).toBe(`/library/drive/connect?connection=${id}&result=ok`);
    expect(dump("drive_oauth_pending")).toBe("[]");
  });
});

describe("can_use_drive: invites, user creation and the admin user page", () => {
  it("is set on the invite, copied on accept, ignored for admins, editable later", async () => {
    const root = await e.user("root", { admin: true });
    const created = await e.http.api.post(
      "/api/admin/invites",
      { canUseDrive: true, maxDriveLibraries: 5, note: "drive" },
      e.as(root),
    );
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ canUseDrive: true, maxDriveLibraries: 5 });
    const plain = await e.http.api.post("/api/admin/invites", {}, e.as(root));
    expect(plain.json()).toMatchObject({ canUseDrive: false, maxDriveLibraries: null });
    const adminInv = await e.http.api.post(
      "/api/admin/invites",
      { makeAdmin: true, canUseDrive: true, maxDriveLibraries: 9, ...e.http.stepUp() },
      e.as(root),
    );
    const listed = (await e.http.api.get("/api/admin/invites", e.as(root))).json().invites;
    expect(listed.find((i: { id: string }) => i.id === created.json().id)).toMatchObject({
      canUseDrive: true,
      maxDriveLibraries: 5,
    });

    const code = (u: string) => u.split("/invite/")[1] as string;
    const accept = async (c: string, username: string) =>
      e.http.svc.invites.accept({ code: c, username, passwordHash: await hashPassword(PASSWORD) })
        .user;
    const withDrive = await accept(code(created.json().url), "viola");
    const without = await accept(code(plain.json().url), "plain");
    const admin = await accept(code(adminInv.json().url), "boss");
    expect(withDrive).toMatchObject({ canUseDrive: true, maxDriveLibraries: 5 });
    expect(without).toMatchObject({ canUseDrive: false, maxDriveLibraries: null });
    expect(admin).toMatchObject({ isAdmin: true, canUseDrive: false, maxDriveLibraries: null });
    expect(e.drive.canConnect(admin)).toBe(true); // admins always may

    // The invited user can connect, within their own cap.
    const viola = {
      account: { id: withDrive.id, username: "viola", password: PASSWORD },
      cookie: (await e.http.login({ username: "viola", password: PASSWORD })).cookie,
    };
    expect((await e.http.api.get("/api/drive/status", e.as(viola))).json()).toMatchObject({
      canConnect: true,
      maxLibraries: 5,
    });

    // Editable on the admin user page; takes effect at once, existing connections are untouched.
    const { id } = await e.connectByo(viola);
    const patched = await e.http.api.patch(
      `/api/admin/users/${withDrive.id}`,
      { canUseDrive: false },
      e.as(root),
    );
    expect(patched.json().user).toMatchObject({ canUseDrive: false, maxDriveLibraries: 5 });
    expect(
      (await e.http.api.post("/api/drive/connections", { mode: "server" }, e.as(viola))).statusCode,
    ).toBe(403);
    expect((await e.http.api.get(`/api/drive/connections/${id}`, e.as(viola))).statusCode).toBe(
      200,
    );
    const cap = await e.http.api.patch(
      `/api/admin/users/${withDrive.id}`,
      { canUseDrive: true, maxDriveLibraries: null },
      e.as(root),
    );
    expect(cap.json().user).toMatchObject({ canUseDrive: true, maxDriveLibraries: null });
    expect((await e.http.api.get("/api/drive/status", e.as(viola))).json().maxLibraries).toBe(3);
    expect(
      (
        await e.http.api.patch(
          `/api/admin/users/${withDrive.id}`,
          { maxDriveLibraries: 51 },
          e.as(root),
        )
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await e.http.api.patch(
          `/api/admin/users/${withDrive.id}`,
          { maxDriveLibraries: -1 },
          e.as(root),
        )
      ).statusCode,
    ).toBe(400);
    expect(e.http.auditActions()).toContain("user.update");
  });

  it("is set when an admin creates a user directly, and shows on the admin view", async () => {
    const root = await e.user("root", { admin: true });
    const r = await e.http.api.post(
      "/api/admin/users",
      { username: "newbie", password: PASSWORD, canUseDrive: true, maxDriveLibraries: 2 },
      e.as(root),
    );
    expect(r.statusCode).toBe(201);
    expect(r.json().user).toMatchObject({ canUseDrive: true, maxDriveLibraries: 2 });
    const other = await e.http.api.post(
      "/api/admin/users",
      { username: "newbie2", password: PASSWORD },
      e.as(root),
    );
    expect(other.json().user).toMatchObject({ canUseDrive: false, maxDriveLibraries: null });
  });

  it("a non-admin cannot change it", async () => {
    const a = await e.user("alice");
    const r = await e.http.api.patch(
      `/api/admin/users/${a.account.id}`,
      { canUseDrive: true },
      e.as(a),
    );
    expect(r.statusCode).toBe(403);
  });
});

describe("schema", () => {
  it("a gdrive library needs an owner and a credential (migration triggers)", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    expect(() => addLibrary(a.account.id, null, "NoCred")).toThrow(
      /needs an owner and a credential/,
    );
    expect(() => {
      e.http.opened.sqlite
        .prepare(
          `INSERT INTO libraries (id, name, kind, prefix, storage_type, credential_id, created_at, updated_at)
           VALUES ('x', 'NoOwner', 'book', 'drive/x/', 'gdrive', ?, 1, 1)`,
        )
        .run(id);
    }).toThrow(/needs an owner and a credential/);
    expect(addLibrary(a.account.id, id, "Fine")).toBe("lib-Fine");
    // S3 libraries are unaffected.
    e.http.opened.sqlite
      .prepare(
        "INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES ('s3lib', 'S3', 'book', 'books/', 1, 1)",
      )
      .run();
    // The existing libraries survived the migration with the s3 default.
    expect(
      e.http.opened.sqlite.prepare("SELECT storage_type FROM libraries WHERE id = 's3lib'").get(),
    ).toEqual({ storage_type: "s3" });
  });

  it("Drive ledger rows do not count toward the S3 quota", async () => {
    const a = await e.user("alice");
    const ins = e.http.opened.sqlite.prepare(
      `INSERT INTO uploaded_objects (id, user_id, library_id, group_id, key, size, kind, created_at, counts_toward_quota)
       VALUES (?, ?, 'l', 'g', ?, ?, 'audio', 1, ?)`,
    );
    ins.run("o1", a.account.id, "k1", 1000, 1);
    ins.run("o2", a.account.id, "k2", 5_000_000, 0);
    expect(uploadedBytes(e.http.opened.db, a.account.id)).toBe(1000);
  });

  it("the janitor drops expired OAuth states and day-old pending credentials", async () => {
    const a = await e.user("alice");
    const created = await e.http.api.post("/api/drive/connections", { mode: "server" }, e.as(a));
    const id = created.json().connection.id as string;
    await e.http.api.post(`/api/drive/connections/${id}/authorize`, {}, e.as(a));
    e.http.opened.sqlite.prepare("UPDATE drive_oauth_states SET expires_at = 1").run();
    e.http.opened.sqlite.prepare("UPDATE drive_credentials SET created_at = 1").run();
    expect(e.drive.janitor()).toEqual({ states: 1, credentials: 1 });
    expect(dump("drive_credentials")).toBe("[]");
  });

  it("deleting a credential detaches its libraries instead of failing (ON DELETE SET NULL)", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    const lib = addLibrary(a.account.id, id);
    e.http.opened.sqlite.prepare("DELETE FROM drive_credentials WHERE id = ?").run(id);
    const row = e.http.opened.sqlite
      .prepare("SELECT credential_id, owner_user_id, storage_type FROM libraries WHERE id = ?")
      .get(lib);
    expect(row).toEqual({
      credential_id: null,
      owner_user_id: a.account.id,
      storage_type: "gdrive",
    });
    // The library is "Disconnected": nothing resolves a credential for it.
    expect(() => e.drive.credentials.forOwner(null, a.account.id)).toThrow(
      CredentialUnavailableError,
    );
    // A new gdrive library still needs both an owner and a credential, and never loses its owner.
    expect(() => addLibrary(a.account.id, null, "Again")).toThrow(
      /needs an owner and a credential/,
    );
    expect(() =>
      e.http.opened.sqlite
        .prepare("UPDATE libraries SET owner_user_id = NULL WHERE id = ?")
        .run(lib),
    ).toThrow(/needs an owner and a credential/);
  });
});

describe("review 6: can_use_drive after connecting (finding 1)", () => {
  it("stops testing, finishing a started sign-in and new shares, but never disconnect", async () => {
    const a = await e.user("alice");
    await e.http.addUser("bob");
    const { id } = await e.connectByo(a);
    const lib = addLibrary(a.account.id, id);
    const share = (canUpload = false) =>
      e.http.api.put(`/api/libraries/${lib}/grants/bob`, { canUpload }, e.as(a));
    expect((await share()).statusCode).toBe(200);
    // A sign-in is started, then an admin switches the toggle off.
    const auth = await e.http.api.post(`/api/drive/connections/${id}/authorize`, {}, e.as(a));
    const visit = e.fake.consent(auth.json().authUrl as string);
    const refresh = cred(id).refresh_enc;
    e.http.svc.users.update(a.account.id, { canUseDrive: false });
    const cb = await e.http.api.get(`/api/drive/oauth/callback?${visit.callbackQuery}`, e.as(a));
    expect(cb.headers.location).toContain("reason=drive_not_allowed");
    expect(cred(id).refresh_enc).toBe(refresh); // nothing was stored
    expect(
      (await e.http.api.post(`/api/drive/connections/${id}/test`, {}, e.as(a))).statusCode,
    ).toBe(403);
    const denied = await share();
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("drive_not_allowed");
    // The owner can still leave: disconnect works.
    expect((await e.http.api.delete(`/api/drive/connections/${id}`, e.as(a))).statusCode).toBe(200);
    expect(cred(id).status).toBe("revoked");
  });
});

describe("review 6: reconnect failures keep the working credential (finding 3)", () => {
  it("a narrowed or wrong-account reconnect revokes nothing and leaves the old token in place", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a, { scopeLevel: "write" });
    const before = cred(id).refresh_enc;
    const narrowed = await e.authorizeAndCallback(a, id, {
      grantScopes: ["https://www.googleapis.com/auth/drive.readonly"],
    });
    expect(narrowed.headers.location).toContain("reason=scope_insufficient");
    e.fake.account = { email: "someone.else@example.test", permissionId: "perm-2" };
    const other = await e.authorizeAndCallback(a, id);
    expect(other.headers.location).toContain("reason=account_mismatch");
    expect(e.fake.revoked).toEqual([]);
    expect(cred(id).refresh_enc).toBe(before);
    expect(cred(id).status).toBe("connected");
  });
});

describe("review 6: read-only server and the mode C folder (finding 10, gap 4)", () => {
  it("SB_DRIVE_READ_ONLY never creates the app folder, but finds an existing one", async () => {
    const ro = await makeDriveEnv({ config: { readOnly: true } });
    try {
      const u = await ro.user("alice");
      const created = await ro.http.api.post(
        "/api/drive/connections",
        { mode: "server" },
        ro.as(u),
      );
      const id = created.json().connection.id as string;
      const cb = await ro.authorizeAndCallback(u, id);
      expect(cb.headers.location).toBe(`/library/drive/connect?connection=${id}&result=ok`);
      const roots = () =>
        [...ro.fake.files.values()].filter((f) => f.appProperties.sb_root === "1");
      expect(roots()).toHaveLength(0);
      // Library creation (no folder named) resolves the app folder through `inspectFolder`.
      const user = ro.http.svc.users.getById(u.account.id) as never;
      await expect(ro.drive.inspectFolder(user, { connectionId: id })).rejects.toMatchObject({
        code: "server_read_only",
      });
      expect(roots()).toHaveLength(0);
      ro.fake.addFolder("SoundBucket", {
        createdByClient: SERVER_CLIENT_ID,
        appProperties: { sb_root: "1" },
      });
      const found = await ro.drive.inspectFolder(user, { connectionId: id });
      expect(found.writable).toBe(false); // the server is read-only
      expect(roots()).toHaveLength(1); // still the one that was there
    } finally {
      await ro.cleanup();
    }
  });
});

describe("review 6: startup log line (spec 6a.1)", () => {
  it("states the modes, the mode C scope and the exact redirect URI, and no secret", () => {
    const line = e.http.logs.find((l) => l.msg === "google drive enabled");
    expect(line).toMatchObject({
      modes: ["byo", "service_account", "server"],
      serverAppScope: "file",
      redirectUri: `${PUBLIC_URL}/api/drive/oauth/callback`,
      readOnly: false,
    });
    expect(JSON.stringify(line)).not.toContain(SERVER_CLIENT_SECRET);
  });

  it("says nothing when Drive is off", async () => {
    const off = await makeDriveEnv({ config: { enabled: false } });
    expect(off.http.logs.some((l) => l.msg === "google drive enabled")).toBe(false);
    await off.cleanup();
  });
});

describe("review 6: sharing with and without SB_DRIVE_ALLOW_SHARED_UPLOADS", () => {
  it("canUpload is refused when the server forbids shared uploads, accepted when it allows them", async () => {
    for (const allow of [false, true]) {
      const x = await makeDriveEnv({ config: { allowSharedUploads: allow } });
      try {
        const owner = await x.user("owner");
        await x.http.addUser("friend");
        const { id } = await x.connectByo(owner);
        e.http.opened.sqlite; // (the outer env is unused here)
        x.http.opened.sqlite
          .prepare(
            `INSERT INTO libraries (id, name, kind, prefix, owner_user_id, storage_type, credential_id, created_at, updated_at)
             VALUES ('lib-x', 'X', 'book', 'drive/lib-x/', ?, 'gdrive', ?, 1, 1)`,
          )
          .run(owner.account.id, id);
        const r = await x.http.api.put(
          "/api/libraries/lib-x/grants/friend",
          { canUpload: true },
          x.as(owner),
        );
        if (allow) {
          expect(r.statusCode).toBe(200);
          expect(r.json().grant).toMatchObject({ canUpload: true, role: "listener" });
          const list = await x.http.api.get("/api/libraries/lib-x/grants", x.as(owner));
          expect(list.json().allowSharedUploads).toBe(true);
        } else {
          expect(r.statusCode).toBe(409);
          expect(r.json().error.code).toBe("drive_shared_uploads_disabled");
        }
      } finally {
        await x.cleanup();
      }
    }
  });
});

describe("review 6: the S3 client never writes under a Drive library's virtual prefix", () => {
  it("refuses staging-less writes, deletes and copies into drive/<id>/ while S3 libraries still work", async () => {
    const a = await e.user("alice");
    const { id } = await e.connectByo(a);
    const lib = addLibrary(a.account.id, id);
    e.http.opened.sqlite
      .prepare(
        "INSERT INTO libraries (id, name, kind, prefix, created_at, updated_at) VALUES ('s3lib', 'S3', 'book', 'books/', 1, 1)",
      )
      .run();
    const scope = {
      isAllowedBucket: () => true,
      stagingPrefix: "_staging/",
      libraryPrefixes: (bucket: string) => s3LibraryPrefixes(e.http.opened.db, "media", bucket),
    };
    const key = `drive/${lib}/Author/Book/01.mp3`;
    expect(() =>
      assertWriteInScope("DeleteObjectCommand", { Bucket: "media", Key: key }, scope),
    ).toThrow(WriteScopeViolationError);
    expect(() =>
      assertWriteInScope(
        "CopyObjectCommand",
        { Bucket: "media", Key: key, CopySource: "media/_staging/u/f" },
        scope,
      ),
    ).toThrow(WriteScopeViolationError);
    expect(() =>
      assertWriteInScope("PutObjectCommand", { Bucket: "media", Key: key }, scope),
    ).toThrow(WriteScopeViolationError);
    // An S3 library of the same bucket is unaffected.
    expect(() =>
      assertWriteInScope("DeleteObjectCommand", { Bucket: "media", Key: "books/a.mp3" }, scope),
    ).not.toThrow();
  });
});
