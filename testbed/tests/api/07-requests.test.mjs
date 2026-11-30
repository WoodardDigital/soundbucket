import assert from "node:assert/strict";
import { before, test } from "node:test";

const LIDARR_WEBHOOK_PASSWORD = process.env.TESTBED_LIDARR_WEBHOOK_PASSWORD ?? "";

import { as, BASE, CATALOG, control, fakesSkip, LIVE, poll } from "./_ctx.mjs";

let skip = false;
before(async () => {
  skip = await fakesSkip();
  if (!skip) {
    const cfg = await (await as("admin")).get("/api/requests/config");
    if (!cfg.enabled) skip = "Lidarr requests are off on this server";
  }
});
const requestable = CATALOG.albums.filter((a) => a.state === "requestable");

async function searchHit(api, album) {
  const { results } = await api.get(`/api/requests/search?q=${encodeURIComponent(album.title)}`);
  return results.find((r) => r.title === album.title);
}

test("request config per role", async (t) => {
  if (skip) return t.skip(skip);
  const alice = await (await as("member")).get("/api/requests/config");
  assert.equal(alice.enabled, true);
  assert.equal(alice.canRequest, true);
  assert.equal(alice.mode, "auto");
  const bob = await (await as("member2")).get("/api/requests/config");
  assert.equal(bob.mode, "approval");
  const admin = await (await as("admin")).get("/api/admin/lidarr");
  assert.equal(admin.configured, true);
  assert.equal(admin.reachable, true, JSON.stringify(admin));
  assert.equal(admin.webhookEnabled, true);
});

test("webhook needs Basic auth; a Test event is recorded", {
  skip: LIVE && "live mode",
}, async (t) => {
  if (skip) return t.skip(skip);
  const url = `${BASE}/api/hooks/lidarr`;
  const anon = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(anon.status, 401);
  const ok = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${Buffer.from(`lidarr:${LIDARR_WEBHOOK_PASSWORD}`).toString("base64")}`,
    },
    body: JSON.stringify({ eventType: "Test", instanceName: "Lidarr" }),
  });
  assert.equal(ok.status, 200);
  const admin = await (await as("admin")).get("/api/admin/lidarr");
  assert.ok(admin.lastWebhook, "last webhook recorded");
});

test("full lifecycle: approval + reject, auto request, grab, import, album appears", {
  skip: LIVE && "live mode",
}, async (t) => {
  if (skip) return t.skip(skip);
  const admin = await as("admin");
  const alice = await as("member");
  const bob = await as("member2");
  let album;
  let hit;
  for (const a of requestable) {
    const h = await searchHit(alice, a);
    if (h && !h.inLibrary && !h.request) {
      album = a;
      hit = h;
      break;
    }
  }
  if (!album) {
    // Every requestable album was already imported by earlier runs: the server must say so.
    const h = await searchHit(alice, requestable[0]);
    assert.ok(h?.inLibrary, "album already in the library");
    const r = await alice.json("POST", "/api/requests", { body: { mbid: h.mbid }, expect: 409 });
    assert.equal(r.data.error.code, "already_in_library");
    return t.skip("all requestable albums already imported on this bed (409 checked)");
  }

  // Approval mode: bob's request waits; the admin rejects it with a reason.
  const pending = await bob.json("POST", "/api/requests", {
    body: { mbid: hit.mbid },
    expect: 201,
  });
  assert.equal(pending.data.request.status, "pending_approval");
  const queue = await admin.get("/api/requests?status=pending_approval");
  assert.ok(queue.requests.some((r) => r.id === pending.data.request.id && r.requester));
  const rejected = await admin.post(`/api/requests/${pending.data.request.id}/reject`, {
    reason: "testbed says no",
  });
  assert.equal(rejected.request.status, "rejected");
  assert.equal(
    (await bob.get(`/api/requests/${pending.data.request.id}`)).request.reason,
    "testbed says no",
  );

  // Auto mode: alice's request goes straight to Lidarr.
  const created = await alice.json("POST", "/api/requests", {
    body: { mbid: hit.mbid },
    expect: 201,
  });
  const id = created.data.request.id;
  assert.equal(created.data.request.status, "sent");
  // bob asking again joins as a watcher.
  const joined = await bob.json("POST", "/api/requests", { body: { mbid: hit.mbid }, expect: 200 });
  assert.equal(joined.data.joined, true);
  // The fakes auto-complete (FAKES_LIDARR_AUTO_COMPLETE_SECONDS); drive it if they have not yet.
  const mbid = album.mbid;
  let driven = false;
  const done = await poll(
    "request available",
    async () => {
      const { request: r } = await alice.get(`/api/requests/${id}`);
      if (r.status === "available") return r;
      if (!driven && Date.now() - r.createdAt > 20_000) {
        driven = true;
        await control("POST", `/lidarr/grab/${mbid}`);
        await control("POST", `/lidarr/complete/${mbid}`);
      }
      return null;
    },
    { timeoutMs: 120_000, intervalMs: 2000 },
  );
  assert.ok(done.itemId);
  assert.ok(done.availableAt);
  const a = await alice.get(`/api/albums/${done.itemId}`);
  assert.equal(a.title, album.title);
  assert.equal(a.tracks.length, album.tracks.length);
  const { request: watched } = await bob.get(`/api/requests/${id}`);
  assert.equal(watched.mine, false);
  assert.equal(watched.status, "available");
  const again = await searchHit(alice, album);
  assert.equal(again.inLibrary, done.itemId);
  const audit = await admin.get("/api/admin/audit?limit=200");
  assert.ok(audit.events.some((e) => e.action === "request.create"));
  assert.ok(audit.events.some((e) => e.action === "request.reject"));
});

test("bad and unknown MBIDs", async (t) => {
  if (skip) return t.skip(skip);
  const alice = await as("member");
  const bad = await alice.json("POST", "/api/requests", { body: { mbid: "nope" }, expect: 400 });
  assert.equal(bad.data.error.code, "invalid_request");
  if (LIVE) return;
  const unknown = await alice.json("POST", "/api/requests", {
    body: { mbid: "99999999-9999-4999-8999-999999999999" },
    expect: 404,
  });
  assert.equal(unknown.data.error.code, "album_not_found");
});
