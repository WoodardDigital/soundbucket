// Google Drive against the fake Google: Google sign-in (mode C, full scope) and own client (mode A)
// through the real OAuth redirect dance, the seeded service-account library (mode B), scans and playback
// through the same-origin media proxy.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { driveFolder } from "../../seed.mjs";
import { as, BASE, IDS, LIVE, poll, web } from "./_ctx.mjs";

let skip = false;
before(async () => {
  if (LIVE) {
    skip = "live mode: Drive tests connect accounts";
    return;
  }
  const s = await (await as("admin")).get("/api/drive/status");
  if (!s.enabled) skip = "Drive is off on this server";
  else if (!IDS.drive) skip = "the seeder made no Drive connection (fakes without Google?)";
});

/**
 * Run a test body that connects through OAuth. Drive connects are rate limited per process (10 an hour), so on a
 * bed that has already run the suite a few times the limit can be reached: skip with a hint instead of failing.
 */
function connecting(body) {
  return async (t) => {
    if (skip) return t.skip(skip);
    try {
      await body(t);
    } catch (err) {
      if (err?.status === 429) {
        return t.skip(
          "Drive connect rate limit reached on this running bed: rerun with `test --restart`",
        );
      }
      throw err;
    }
  };
}

/** authorize -> fake consent (auto) -> callback with the owner's cookie session. */
async function oauthConnect(api, connectionId) {
  const { authUrl } = await api.post(`/api/drive/connections/${connectionId}/authorize`, {
    client: "web",
  });
  assert.ok(authUrl.startsWith(`${BASE}/google/o/oauth2/v2/auth?`), authUrl);
  const u = new URL(authUrl);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("access_type"), "offline");
  // `auto=1` skips the consent page even when the fakes show it.
  const consent = await fetch(`${authUrl}&auto=1`, { redirect: "manual" });
  assert.equal(consent.status, 302);
  const back = new URL(consent.headers.get("location"));
  assert.equal(`${back.origin}${back.pathname}`, `${BASE}/api/drive/oauth/callback`);
  const cb = await api.raw("GET", `${back.pathname}${back.search}`);
  assert.equal(cb.status, 302);
  const done = new URL(cb.headers.get("location"), BASE);
  assert.equal(done.searchParams.get("result"), "ok", done.toString());
  const { connection } = await api.get(`/api/drive/connections/${connectionId}`);
  assert.equal(connection.status, "connected");
  return connection;
}

async function waitScan(api, libraryId) {
  return poll(
    "drive scan",
    async () => {
      const { runs } = await api.get(`/api/libraries/${libraryId}/scans?limit=1`);
      return runs[0] && runs[0].status !== "running" && runs[0];
    },
    { timeoutMs: 90_000 },
  );
}

test("status: every production mode is offered", async (t) => {
  if (skip) return t.skip(skip);
  const s = await (await as("member")).get("/api/drive/status");
  assert.equal(s.canConnect, true);
  assert.deepEqual([...s.modes].sort(), ["byo", "server", "service_account"]);
  assert.equal(s.redirectUri, `${BASE}/api/drive/oauth/callback`);
  const bob = await (await as("member2")).get("/api/drive/status");
  assert.equal(bob.canConnect, false);
});

test("service account (seeded): library scanned, track streams via the proxy", async (t) => {
  if (skip) return t.skip(skip);
  const admin = await as("admin");
  const run = await waitScan(admin, IDS.drive.library);
  assert.equal(run.status, "ok", JSON.stringify(run));
  const { albums } = await admin.get(`/api/albums?library=${IDS.drive.library}`);
  assert.ok(albums.length >= 2, `albums on Drive: ${albums.map((a) => a.title)}`);
  const a = await admin.get(`/api/albums/${albums[0].id}`);
  const s = await admin.get(`/api/tracks/${a.tracks[0].id}/stream`);
  assert.match(s.url, /^\/api\/media\/tracks\//, "same-origin proxy, never a Google URL");
  const r = await admin.raw("GET", s.url, { headers: { range: "bytes=0-99" } });
  assert.equal(r.status, 206);
  assert.equal((await r.arrayBuffer()).byteLength, 100);
  const info = await admin.get(`/api/libraries/${IDS.drive.library}/drive`);
  assert.equal(info.status, "connected");
  assert.ok(!JSON.stringify(info).includes("googleapis"));
});

test(
  "Google sign-in (mode C): connect, Drive library, scan, stream, disconnect",
  connecting(async () => {
    const alice = await web("member");
    const { connection } = await alice.post("/api/drive/connections", {
      mode: "server",
      label: "Testbed sign-in",
    });
    assert.equal(connection.status, "pending");
    const c = await oauthConnect(alice, connection.id);
    assert.equal(c.accountEmail ?? "testbed.user@example.test", "testbed.user@example.test");
    const folder = await driveFolder(alice, connection.id, ["SoundBucket Test", "Audiobooks"]);
    const check = await alice.post("/api/drive/folders/check", {
      connectionId: connection.id,
      folder,
    });
    assert.equal(check.name, "Audiobooks");
    const { library } = await alice.post("/api/libraries", {
      name: `Drive books ${Date.now().toString(36)}`,
      kind: "book",
      source: { type: "gdrive", connectionId: connection.id, folder },
    });
    assert.equal(library.storageType, "gdrive");
    const run = await waitScan(alice, library.id);
    assert.equal(run.status, "ok", JSON.stringify(run));
    const { items } = await alice.get(`/api/items?kind=book&library=${library.id}`);
    assert.equal(items.length, 2);
    const s = await alice.get(`/api/items/${items[0].id}/stream`);
    assert.match(s.files[0].url, /^\/api\/media\/items\//);
    const r = await alice.raw("GET", s.files[0].url, { headers: { range: "bytes=0-9" } });
    assert.equal(r.status, 206);
    await r.arrayBuffer();
    // bob has no grant: the library does not exist for him.
    const bob = await as("member2");
    assert.equal((await bob.json("GET", `/api/items/${items[0].id}`, { expect: 404 })).status, 404);
    // Clean up: library rows, then the connection (Drive itself is never touched).
    await alice.json("DELETE", `/api/libraries/${library.id}`, { expect: [200, 204] });
    await alice.json("DELETE", `/api/drive/connections/${connection.id}`, { expect: [200, 204] });
  }),
);

test(
  "own client (mode A): connect and test the connection",
  connecting(async () => {
    const alice = await web("member");
    const { connection } = await alice.post("/api/drive/connections", {
      mode: "byo",
      label: "Testbed own client",
      scopeLevel: "read",
      clientId: "testbed-client-id.apps.googleusercontent.com",
      clientSecret: process.env.TESTBED_GOOGLE_CLIENT_SECRET,
    });
    await oauthConnect(alice, connection.id);
    const tested = await alice.post(`/api/drive/connections/${connection.id}/test`, {});
    assert.ok(tested);
    const root = await alice.get(`/api/drive/connections/${connection.id}/folders?parent=root`);
    assert.ok(root.entries.some((e) => e.name === "SoundBucket Test"));
    assert.ok(!JSON.stringify(root).includes("googleapis"));
    await alice.json("DELETE", `/api/drive/connections/${connection.id}`, { expect: [200, 204] });
  }),
);
