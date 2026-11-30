// MCP over the HTTP transport with SoundBucket's own OAuth: dynamic registration, authorize with a
// cookie session, consent, PKCE token exchange, JSON-RPC calls, revoke.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { withTotp } from "../../lib.mjs";
import { as, BASE, CREDS, destructive, web } from "./_ctx.mjs";

const REDIRECT = "http://127.0.0.1:47123/callback";
const b64url = (b) => b.toString("base64url");

async function rpc(token, method, params, id = 1) {
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await r.text();
  return { status: r.status, headers: r.headers, body: text ? JSON.parse(text) : null };
}

/** The whole OAuth dance for a cookie session; returns tokens. */
async function connect(role, scopes, { totpSecret } = {}) {
  const meta = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  const reg = await fetch(meta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [REDIRECT],
      client_name: `testbed ${role}`,
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(reg.status, 201);
  const { client_id } = await reg.json();
  assert.match(client_id, /^sbc_/);
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(8));
  const api = await web(role);
  const q = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
    state,
    scope: scopes.join(" "),
  });
  const auth = await api.raw("GET", `/oauth/authorize?${q}`);
  assert.equal(auth.status, 302);
  const loc = new URL(auth.headers.get("location"));
  assert.equal(loc.pathname, "/connect/authorize");
  const requestId = loc.searchParams.get("request");
  const view = await api.get(`/api/oauth/requests/${requestId}`);
  assert.ok(view.scopes.includes("library:read"));
  const send = async (totpCode) => {
    const r = await api.json("POST", "/api/oauth/consent", {
      body: {
        request: requestId,
        scopes: view.scopes,
        approve: true,
        ...(totpCode ? { totpCode } : {}),
      },
      expect: [200, 403],
    });
    return { ok: r.status === 200, code: r.data?.error?.code, data: r.data };
  };
  const consent = totpSecret ? await withTotp(totpSecret, send) : await send();
  assert.ok(consent.ok, JSON.stringify(consent.data));
  const back = new URL(consent.data.redirectUrl);
  assert.equal(back.searchParams.get("state"), state);
  const code = back.searchParams.get("code");
  const tok = await fetch(meta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      client_id,
      resource: `${BASE}/mcp`,
    }),
  });
  assert.equal(tok.status, 200);
  const tokens = await tok.json();
  assert.match(tokens.access_token, /^sbat_/);
  return { ...tokens, client_id, meta, api };
}

test("discovery documents", async () => {
  const pr = await (await fetch(`${BASE}/.well-known/oauth-protected-resource`)).json();
  assert.equal(pr.resource, `${BASE}/mcp`);
  const as_ = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(as_.code_challenge_methods_supported, ["S256"]);
  const none = await rpc(null, "tools/list", {});
  assert.equal(none.status, 401);
  assert.match(none.headers.get("www-authenticate") ?? "", /resource_metadata=/);
});

test("member connection: initialize, tools, calls, revoke", destructive(), async () => {
  const t = await connect("member", ["library:read", "library:write"]);
  const init = await rpc(t.access_token, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "testbed", version: "1.0.0" },
  });
  assert.equal(init.status, 200, JSON.stringify(init.body));
  assert.ok(init.body.result.serverInfo);
  const list = await rpc(t.access_token, "tools/list", {}, 2);
  const names = list.body.result.tools.map((x) => x.name);
  for (const n of ["whoami", "search", "list_playlists", "create_playlist"])
    assert.ok(names.includes(n), n);
  assert.ok(!names.some((n) => n.startsWith("admin_")), "no admin tools for a member");
  assert.ok(!names.some((n) => /delete|remove|purge/.test(n)));
  const who = await rpc(t.access_token, "tools/call", { name: "whoami", arguments: {} }, 3);
  assert.equal(who.body.result.isError ?? false, false, JSON.stringify(who.body));
  assert.equal(
    who.body.result.structuredContent.username ?? who.body.result.structuredContent.user?.username,
    CREDS.users.member.username,
  );
  const search = await rpc(
    t.access_token,
    "tools/call",
    { name: "search", arguments: { query: "a" } },
    4,
  );
  assert.equal(search.status, 200);
  // MCP tokens never work on /api, and session cookies never work on /mcp.
  const onApi = await fetch(`${BASE}/api/me`, {
    headers: { authorization: `Bearer ${t.access_token}` },
  });
  assert.equal(onApi.status, 401);
  const conns = await t.api.get("/api/me/connections");
  assert.ok(conns.connections.some((c) => c.clientName === "testbed member"));
  // Revoke and the token stops working.
  const rv = await fetch(t.meta.revocation_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: t.refresh_token, client_id: t.client_id }),
  });
  assert.equal(rv.status, 200);
  assert.equal((await rpc(t.access_token, "tools/list", {})).status, 401);
});

test(
  "admin connection with a fresh TOTP code gets admin tools",
  destructive({
    skip: CREDS.users.ops?.totpSecret ? false : "no TOTP admin",
  }),
  async () => {
    const t = await connect("ops", ["library:read", "admin:read"], {
      totpSecret: CREDS.users.ops.totpSecret,
    });
    const list = await rpc(t.access_token, "tools/list", {});
    const names = list.body.result.tools.map((x) => x.name);
    assert.ok(names.includes("admin_list_users"));
    const status = await rpc(
      t.access_token,
      "tools/call",
      { name: "admin_server_status", arguments: {} },
      2,
    );
    assert.equal(status.body.result.isError ?? false, false, JSON.stringify(status.body));
    const admin = await as("admin");
    const audit = await admin
      .get("/api/admin/audit?action=mcp.admin_read&limit=5")
      .catch(() => null);
    if (audit) assert.ok(audit.events.length > 0);
    const { connections } = await t.api.get("/api/me/connections");
    for (const c of connections)
      await t.api.json("DELETE", `/api/me/connections/${c.id}`, { expect: [200, 204] });
  },
);
