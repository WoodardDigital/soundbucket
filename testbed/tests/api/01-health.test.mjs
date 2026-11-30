import assert from "node:assert/strict";
import { test } from "node:test";
import { BASE, METRICS_TOKEN } from "./_ctx.mjs";

test("healthz, readyz, version and web-config answer publicly", async () => {
  assert.deepEqual(await (await fetch(`${BASE}/healthz`)).json(), { status: "ok" });
  const ready = await fetch(`${BASE}/readyz`);
  assert.equal(ready.status, 200);
  const r = await ready.json();
  assert.ok(["ok", "degraded"].includes(r.status));
  // Anonymous callers get the status only; the check detail needs the metrics bearer.
  assert.equal(r.checks, undefined, "no check detail without the metrics token");
  if (METRICS_TOKEN) {
    const full = await (
      await fetch(`${BASE}/readyz`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } })
    ).json();
    assert.equal(full.checks.db.ok, true);
    assert.equal(full.checks.ffprobe.ok, true);
    assert.equal(full.checks.storage.ok, true, "media bucket reachable through the TLS front");
  }
  const v = await (await fetch(`${BASE}/api/version`)).json();
  assert.match(v.version, /^\d+\.\d+\.\d+/);
  assert.equal(v.node, undefined, "no runtime version disclosed");
  if (BASE.startsWith("https://")) {
    assert.match(ready.headers.get("strict-transport-security") ?? "", /max-age=\d+/);
  }
  const wc = await fetch(`${BASE}/api/web-config`);
  assert.equal(wc.headers.get("cache-control"), "no-store");
  assert.equal(typeof (await wc.json()).devNoCache, "boolean");
});

test("metrics need the bearer token", {
  skip: METRICS_TOKEN ? false : "no metrics token",
}, async () => {
  const anon = await fetch(`${BASE}/metrics`);
  assert.equal(anon.status, 401);
  assert.match(anon.headers.get("www-authenticate") ?? "", /Bearer/);
  const ok = await fetch(`${BASE}/metrics`, {
    headers: { authorization: `Bearer ${METRICS_TOKEN}` },
  });
  assert.equal(ok.status, 200);
  const text = await ok.text();
  for (const m of ["sb_build_info", "sb_http_request_duration_seconds", "sb_sessions_active"]) {
    assert.ok(text.includes(m), `metric ${m}`);
  }
});

test("client error reports are accepted without a session", async () => {
  const r = await fetch(`${BASE}/api/client-errors`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      kind: "playback",
      message: "testbed probe https://x/y?token=secret",
      page: "/books",
      appVersion: "testbed",
    }),
  });
  assert.equal(r.status, 204);
  const bad = await fetch(`${BASE}/api/client-errors`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "nope", message: "" }),
  });
  assert.equal(bad.status, 400);
});

test("unknown routes are 404 not_found with the error shape", async () => {
  const r = await fetch(`${BASE}/api/does-not-exist`);
  assert.equal(r.status, 404);
  const body = await r.json();
  assert.equal(typeof body.error.code, "string");
});
