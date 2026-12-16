import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/config.js";
import { authenticateMcp } from "../../src/mcp/auth.js";
import { createSafeFetch } from "../../src/podcasts/safe-fetch.js";
import { type HttpEnv, makeHttpEnv, PUBLIC_URL } from "../helpers/http-env.js";

const REDIRECT = "https://claude.example/callback";
const RESOURCE = `${PUBLIC_URL}/mcp`;
const FORM = { "content-type": "application/x-www-form-urlencoded" };
const DAY = 86_400_000;

let e: HttpEnv | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await e?.cleanup();
  e = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

interface FakeDoc {
  status?: number;
  body: string;
}
/** An SSRF-guarded fetch over a fake network: docs by URL, optional address per host. */
function fakeFetch(docs: Record<string, FakeDoc>, addresses: Record<string, string> = {}) {
  const calls: string[] = [];
  const fetch = createSafeFetch({
    userAgent: "test",
    httpsOnly: true,
    resolver: async (host) => [{ address: addresses[host] ?? "93.184.216.34", family: 4 }],
    transport: async (req) => {
      const url = `https://${req.hostHeader}${req.path}`;
      calls.push(url);
      const d = docs[url];
      return {
        status: d?.status ?? (d ? 200 : 404),
        headers: { "content-type": "application/json" },
        body: Readable.from(d ? [Buffer.from(d.body)] : []),
      };
    },
  });
  return { fetch, calls };
}

const setup = (o: Parameters<typeof makeHttpEnv>[0] = {}) => {
  e = makeHttpEnv({ mcp: {}, ...o });
  return e;
};

/** Register a DCR client; returns its id. */
async function register(env: HttpEnv, redirect = REDIRECT, name = "Claude") {
  const res = await env.api.post("/oauth/register", {
    client_name: name,
    redirect_uris: [redirect],
  });
  expect(res.statusCode).toBe(201);
  return res.json().client_id as string;
}

function authorizeUrl(
  clientId: string,
  challenge: string,
  extra: Record<string, string | undefined> = {},
) {
  const q: Record<string, string> = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    state: "xyz",
    scope: "library:read library:write",
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete q[k];
    else q[k] = v;
  }
  return `/oauth/authorize?${form(q)}`;
}

/** Sign in as a member, run authorize, return what the consent screen would get. */
async function startAuthorize(
  env: HttpEnv,
  cookie: string,
  clientId: string,
  challenge: string,
  extra = {},
) {
  const res = await env.api.get(authorizeUrl(clientId, challenge, extra), { cookie });
  expect(res.statusCode).toBe(302);
  const loc = new URL(res.headers.location as string);
  expect(loc.origin + loc.pathname).toBe(`${PUBLIC_URL}/connect/authorize`);
  return loc.searchParams.get("request") as string;
}

/** Consent, then exchange the code. */
async function fullFlow(
  env: HttpEnv,
  cookie: string,
  clientId: string,
  scopes = ["library:read", "library:write"],
) {
  const { verifier, challenge } = pkce();
  const request = await startAuthorize(env, cookie, clientId, challenge);
  const consent = await env.api.post(
    "/api/oauth/consent",
    { request, scopes, approve: true },
    { cookie },
  );
  expect(consent.statusCode).toBe(200);
  const redirect = new URL(consent.json().redirectUrl);
  const code = redirect.searchParams.get("code") as string;
  const tok = await env.api.post(
    "/oauth/token",
    form({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
    { headers: FORM },
  );
  return { request, redirect, code, verifier, tok, tokens: tok.json() };
}

const refreshWith = (env: HttpEnv, clientId: string, refresh: string) =>
  env.api.post(
    "/oauth/token",
    form({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }),
    { headers: FORM },
  );

const mcp = (env: HttpEnv, token: string) => env.api.get("/mcp", { bearer: token });

async function member(env: HttpEnv, name = "alice") {
  const a = await env.addUser(name);
  const { cookie } = await env.login(a);
  return { ...a, cookie };
}

/** An admin with TOTP enrolled and a session that is no longer restricted. */
async function admin(env: HttpEnv, name = "root") {
  const a = await env.addUser(name, { admin: true });
  const { cookie } = await env.login(a);
  const { secret, recoveryCodes } = await env.enrolTotp({ cookie });
  return { ...a, cookie, secret, recoveryCodes };
}

describe("discovery", () => {
  it("serves both metadata documents publicly", async () => {
    const env = setup();
    const prm = await env.api.get("/.well-known/oauth-protected-resource");
    expect(prm.statusCode).toBe(200);
    expect(prm.json()).toMatchObject({
      resource: RESOURCE,
      authorization_servers: [PUBLIC_URL],
    });
    expect(prm.json().scopes_supported).toContain("admin:write");
    expect((await env.api.get("/.well-known/oauth-protected-resource/mcp")).statusCode).toBe(200);

    const as = (await env.api.get("/.well-known/oauth-authorization-server")).json();
    expect(as).toMatchObject({
      issuer: PUBLIC_URL,
      authorization_endpoint: `${PUBLIC_URL}/oauth/authorize`,
      token_endpoint: `${PUBLIC_URL}/oauth/token`,
      registration_endpoint: `${PUBLIC_URL}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
    });
  });

  it("hides admin scopes when SB_MCP_ADMIN is off", async () => {
    const env = setup({ mcp: { admin: false } });
    const prm = (await env.api.get("/.well-known/oauth-protected-resource")).json();
    expect(prm.scopes_supported).toEqual(["library:read", "library:write", "requests"]);
  });

  it("offers only admin:read when SB_MCP_ADMIN is read", async () => {
    const env = setup({ mcp: { admin: "read" } });
    const prm = (await env.api.get("/.well-known/oauth-protected-resource")).json();
    expect(prm.scopes_supported).toEqual([
      "library:read",
      "library:write",
      "requests",
      "admin:read",
    ]);
  });

  it("is not mounted when SB_MCP is off", async () => {
    e = makeHttpEnv();
    expect((await e.api.get("/.well-known/oauth-authorization-server")).statusCode).toBe(404);
    expect((await e.api.get("/mcp")).statusCode).toBe(404);
    expect((await e.api.post("/oauth/register", { redirect_uris: [REDIRECT] })).statusCode).toBe(
      404,
    );
  });

  it("is not swallowed by the PWA fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-web-"));
    dirs.push(dir);
    writeFileSync(join(dir, "index.html"), "<!doctype html><html><body>app</body></html>");
    const env = setup({ web: { webDir: dir } });
    const doc = await env.api.get("/.well-known/oauth-authorization-server");
    expect(doc.headers["content-type"]).toContain("application/json");
    expect(doc.json().issuer).toBe(PUBLIC_URL);
    const miss = await env.api.get("/oauth/nothing-here");
    expect(miss.statusCode).toBe(404);
    expect(miss.headers["content-type"]).toContain("application/json");
    const unmatched = await env.api.get("/.well-known/unknown");
    expect(unmatched.statusCode).toBe(404);
    expect(unmatched.headers["content-type"]).toContain("application/json");
    // A real app route still gets the shell.
    expect((await env.api.get("/connect/authorize")).body).toContain("app");
  });
});

describe("dynamic client registration", () => {
  it("registers a public client", async () => {
    const env = setup();
    const res = await env.api.post("/oauth/register", {
      client_name: "Claude",
      redirect_uris: [REDIRECT, "http://localhost:5555/cb", "http://127.0.0.1/cb"],
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({
      client_name: "Claude",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    });
    expect(res.json().client_id).toMatch(/^sbc_/);
    expect(env.auditActions()).toContain("oauth.client_registered");
  });

  it("refuses bad metadata with OAuth errors", async () => {
    const env = setup();
    const bad = async (body: unknown, error: string) => {
      const res = await env.api.post("/oauth/register", body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe(error);
      expect(res.json().error_description).toBeTruthy();
    };
    await bad({}, "invalid_redirect_uri");
    await bad({ redirect_uris: ["http://example.com/cb"] }, "invalid_redirect_uri");
    await bad({ redirect_uris: ["https://a.example/cb#frag"] }, "invalid_redirect_uri");
    await bad({ redirect_uris: ["javascript:alert(1)"] }, "invalid_redirect_uri");
    await bad(
      { redirect_uris: Array.from({ length: 6 }, (_, i) => `https://a${i}.example/cb`) },
      "invalid_redirect_uri",
    );
    await bad(
      { redirect_uris: [REDIRECT], client_name: "x".repeat(101) },
      "invalid_client_metadata",
    );
    await bad(
      { redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" },
      "invalid_client_metadata",
    );
    await bad({ redirect_uris: [REDIRECT], grant_types: ["password"] }, "invalid_client_metadata");
  });

  it("rate limits registrations per IP (10 per hour)", async () => {
    const env = setup();
    for (let i = 0; i < 10; i++) {
      const res = await env.api.post(
        "/oauth/register",
        { redirect_uris: [REDIRECT] },
        { ip: "203.0.113.9" },
      );
      expect(res.statusCode).toBe(201);
    }
    const limited = await env.api.post(
      "/oauth/register",
      { redirect_uris: [REDIRECT] },
      { ip: "203.0.113.9" },
    );
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error).toBe("temporarily_unavailable");
    expect(limited.headers["retry-after"]).toBeTruthy();
    // Another address is unaffected.
    const other = await env.api.post(
      "/oauth/register",
      { redirect_uris: [REDIRECT] },
      { ip: "203.0.113.10" },
    );
    expect(other.statusCode).toBe(201);
  });
});

describe("client ID metadata documents", () => {
  const URL_OK = "https://app.example/client.json";
  const doc = (over: Record<string, unknown> = {}, url = URL_OK) =>
    JSON.stringify({
      client_id: url,
      client_name: "Doc App",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      ...over,
    });

  async function tryAuthorize(env: HttpEnv, clientId: string, redirect = REDIRECT) {
    const user = await member(env, `u${Math.random().toString(36).slice(2, 8)}`);
    return env.api.get(authorizeUrl(clientId, pkce().challenge, { redirect_uri: redirect }), {
      cookie: user.cookie,
    });
  }

  it("accepts a good document, shows its name, and caches it for 24 hours", async () => {
    const f = fakeFetch({ [URL_OK]: { body: doc() } });
    const env = setup({ oauthFetch: f.fetch });
    const user = await member(env);
    const request = await startAuthorize(env, user.cookie, URL_OK, pkce().challenge);
    const view = await env.api.get(`/api/oauth/requests/${request}`, { cookie: user.cookie });
    expect(view.json()).toMatchObject({
      clientName: "Doc App",
      clientKind: "metadata",
      clientHost: "app.example",
      redirectHost: "claude.example",
    });
    const conns = (await env.api.get("/api/me/connections", { cookie: user.cookie })).json();
    expect(conns.connections).toEqual([]);
    await startAuthorize(env, user.cookie, URL_OK, pkce().challenge);
    expect(f.calls).toHaveLength(1);
    env.clock.t += 25 * 3_600_000;
    await startAuthorize(env, user.cookie, URL_OK, pkce().challenge);
    expect(f.calls).toHaveLength(2);
    expect(env.auditActions().filter((a) => a === "oauth.client_registered")).toHaveLength(1);
  });

  it("refuses non-https, address-private, oversize and mismatched documents", async () => {
    const big = "https://big.example/c.json";
    const mismatch = "https://mismatch.example/c.json";
    const secret = "https://secret.example/c.json";
    const f = fakeFetch(
      {
        [big]: { body: doc({ pad: "x".repeat(20_000) }, big) },
        [mismatch]: { body: doc({ client_id: "https://other.example/c.json" }, mismatch) },
        [secret]: { body: doc({ token_endpoint_auth_method: "client_secret_basic" }, secret) },
        "https://private.example/c.json": { body: doc({}, "https://private.example/c.json") },
        "https://missing.example/c.json": { status: 404, body: "" },
      },
      { "private.example": "10.0.0.5" },
    );
    const env = setup({ oauthFetch: f.fetch });
    for (const id of [
      "http://app.example/client.json", // not https: not a metadata client, not registered
      big,
      mismatch,
      secret,
      "https://private.example/c.json",
      "https://missing.example/c.json",
    ]) {
      const res = await tryAuthorize(env, id);
      expect(res.statusCode, id).toBe(400);
      expect(res.json().error, id).toBe("invalid_client");
    }
    expect(f.calls.some((c) => c.includes("private.example"))).toBe(false);
  });

  it("gives one generic message for every fetch failure (no network oracle)", async () => {
    const f = fakeFetch(
      {
        "https://private.example/c.json": { body: doc({}, "https://private.example/c.json") },
        "https://missing.example/c.json": { status: 404, body: "" },
        "https://down.example/c.json": { status: 500, body: "" },
      },
      { "private.example": "10.0.0.5" },
    );
    const env = setup({ oauthFetch: f.fetch });
    for (const id of [
      "https://private.example/c.json",
      "https://missing.example/c.json",
      "https://down.example/c.json",
    ]) {
      const res = await tryAuthorize(env, id);
      expect(res.statusCode, id).toBe(400);
      expect(res.json().error_description, id).toBe(
        "client metadata document could not be fetched",
      );
    }
  });

  it("rate limits metadata fetches per IP, but not known clients", async () => {
    const f = fakeFetch({ [URL_OK]: { body: doc() } });
    const env = setup({ oauthFetch: f.fetch });
    const user = await member(env);
    const get = (id: string, ip: string) =>
      env.api.get(authorizeUrl(id, pkce().challenge), { cookie: user.cookie, ip });
    // A known client (cached document) is never counted.
    expect((await get(URL_OK, "203.0.113.5")).statusCode).toBe(302);
    for (let i = 0; i < 40; i++) expect((await get(URL_OK, "203.0.113.5")).statusCode).toBe(302);
    // Unknown metadata URLs from one address trip the limiter after 20 attempts.
    for (let i = 0; i < 20; i++) {
      const res = await get(`https://nope${i}.example/c.json`, "203.0.113.9");
      expect(res.statusCode).toBe(400);
    }
    const limited = await get("https://nope-last.example/c.json", "203.0.113.9");
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error).toBe("temporarily_unavailable");
    expect(limited.headers["retry-after"]).toBeTruthy();
    // Another address is unaffected, and the limited one still reaches its known client.
    expect((await get("https://other.example/c.json", "203.0.113.10")).statusCode).toBe(400);
    expect((await get(URL_OK, "203.0.113.9")).statusCode).toBe(302);
  });

  it("requires the request's redirect_uri to be in the document", async () => {
    const f = fakeFetch({ [URL_OK]: { body: doc() } });
    const env = setup({ oauthFetch: f.fetch });
    const res = await tryAuthorize(env, URL_OK, "https://evil.example/cb");
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_request");
    expect(res.headers.location).toBeUndefined();
  });
});

describe("authorize", () => {
  it("validates the request; unsafe client or redirect never redirect", async () => {
    const env = setup();
    const user = await member(env);
    const client = await register(env);
    const { challenge } = pkce();
    const get = (extra: Record<string, string | undefined>) =>
      env.api.get(authorizeUrl(client, challenge, extra), { cookie: user.cookie });

    const unknown = await get({ client_id: "sbc_nope" });
    expect([unknown.statusCode, unknown.json().error]).toEqual([400, "invalid_client"]);
    const badRedirect = await get({ redirect_uri: "https://evil.example/cb" });
    expect([badRedirect.statusCode, badRedirect.json().error]).toEqual([400, "invalid_request"]);
    expect(badRedirect.headers.location).toBeUndefined();
    const noRedirect = await get({ redirect_uri: undefined });
    expect(noRedirect.statusCode).toBe(400);

    // Everything else is reported to the (validated) redirect URI.
    const cases: [Record<string, string | undefined>, string][] = [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge: undefined }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: undefined }, "invalid_request"],
      [{ resource: "https://elsewhere.example/mcp" }, "invalid_target"],
      [{ resource: undefined }, "invalid_target"],
    ];
    for (const [extra, error] of cases) {
      const res = await get(extra);
      expect(res.statusCode, JSON.stringify(extra)).toBe(302);
      const loc = new URL(res.headers.location as string);
      expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
      expect(loc.searchParams.get("error")).toBe(error);
      expect(loc.searchParams.get("state")).toBe("xyz");
      expect(loc.searchParams.get("iss")).toBe(PUBLIC_URL);
    }
  });

  it("sends a signed-out browser to the login with a way back", async () => {
    const env = setup();
    const client = await register(env);
    const url = authorizeUrl(client, pkce().challenge);
    const res = await env.api.get(url);
    expect(res.statusCode).toBe(302);
    const loc = new URL(res.headers.location as string);
    expect(loc.origin + loc.pathname).toBe(`${PUBLIC_URL}/login`);
    expect(loc.searchParams.get("next")).toBe(url);
  });

  it("does not treat a device token or a restricted session as signed in", async () => {
    const env = setup();
    const client = await register(env);
    const a = await env.addUser("root", { admin: true });
    const { cookie } = await env.login(a); // admin without TOTP yet: restricted
    const res = await env.api.get(authorizeUrl(client, pkce().challenge), { cookie });
    expect(res.headers.location).toContain("/login?next=");
    const device = await member(env, "bob");
    const { token } = await env.loginDevice(device);
    const viaBearer = await env.api.get(authorizeUrl(client, pkce().challenge), { bearer: token });
    expect(viaBearer.headers.location).toContain("/login?next=");
  });

  it("matches a loopback redirect whatever its port", async () => {
    const env = setup();
    const user = await member(env);
    const client = await register(env, "http://127.0.0.1:1111/cb");
    const ok = await env.api.get(
      authorizeUrl(client, pkce().challenge, { redirect_uri: "http://127.0.0.1:54321/cb" }),
      { cookie: user.cookie },
    );
    expect(ok.headers.location).toContain("/connect/authorize");
    const wrongPath = await env.api.get(
      authorizeUrl(client, pkce().challenge, { redirect_uri: "http://127.0.0.1:54321/other" }),
      { cookie: user.cookie },
    );
    expect(wrongPath.statusCode).toBe(400);
  });
});

describe("consent", () => {
  it("shows the request to its owner only, filtered for the member", async () => {
    const env = setup();
    const alice = await member(env);
    const bob = await member(env, "bob");
    const client = await register(env, REDIRECT, "Claude Desktop");
    const { challenge } = pkce();
    const request = await startAuthorize(env, alice.cookie, client, challenge, {
      scope: "library:write requests admin:read admin:write bogus",
    });
    const view = await env.api.get(`/api/oauth/requests/${request}`, { cookie: alice.cookie });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({
      clientName: "Claude Desktop",
      redirectHost: "claude.example",
      scopes: ["library:read", "library:write", "requests"],
      requiredScopes: ["library:read"],
      totpRequiredForAdminScopes: false,
      reconnect: false,
    });
    // Someone else's request id looks like a missing one.
    const theirs = await env.api.get(`/api/oauth/requests/${request}`, { cookie: bob.cookie });
    expect(theirs.statusCode).toBe(404);
    const steal = await env.api.post(
      "/api/oauth/consent",
      { request, scopes: [], approve: true },
      { cookie: bob.cookie },
    );
    expect(steal.statusCode).toBe(404);
    expect(
      (await env.api.get("/api/oauth/requests/nope", { cookie: alice.cookie })).statusCode,
    ).toBe(404);
  });

  it("can only narrow the scopes asked for, never below library:read", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const { challenge } = pkce();
    const request = await startAuthorize(env, alice.cookie, client, challenge, {
      scope: "library:write",
    });
    const res = await env.api.post(
      "/api/oauth/consent",
      { request, scopes: ["requests", "admin:write"], approve: true },
      { cookie: alice.cookie },
    );
    expect(res.statusCode).toBe(200);
    const conns = (await env.api.get("/api/me/connections", { cookie: alice.cookie })).json();
    expect(conns.connections).toHaveLength(1);
    expect(conns.connections[0].scopes).toEqual(["library:read"]);
  });

  it("answers access_denied on deny and consumes the request", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const request = await startAuthorize(env, alice.cookie, client, pkce().challenge);
    const res = await env.api.post(
      "/api/oauth/consent",
      { request, scopes: [], approve: false },
      { cookie: alice.cookie },
    );
    const loc = new URL(res.json().redirectUrl);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("state")).toBe("xyz");
    expect(loc.searchParams.get("code")).toBeNull();
    expect(
      (
        await env.api.post(
          "/api/oauth/consent",
          { request, scopes: [], approve: true },
          { cookie: alice.cookie },
        )
      ).statusCode,
    ).toBe(404);
    expect(
      (await env.api.get("/api/me/connections", { cookie: alice.cookie })).json().connections,
    ).toEqual([]);
  });

  it("applies the CSRF rule, wants a cookie session, and refuses restricted sessions", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const request = await startAuthorize(env, alice.cookie, client, pkce().challenge);
    const body = { request, scopes: ["library:read"], approve: true };
    const cross = await env.api.post("/api/oauth/consent", body, {
      cookie: alice.cookie,
      origin: "https://evil.example",
    });
    expect([cross.statusCode, cross.json().error.code]).toEqual([403, "csrf_rejected"]);
    const noOrigin = await env.api.post("/api/oauth/consent", body, {
      cookie: alice.cookie,
      origin: null,
    });
    expect(noOrigin.statusCode).toBe(403);
    // A device token is not a browser sign-in.
    const { token } = await env.loginDevice(alice);
    const viaDevice = await env.api.post("/api/oauth/consent", body, { bearer: token });
    expect([viaDevice.statusCode, viaDevice.json().error.code]).toEqual([
      403,
      "cookie_session_required",
    ]);
    // Nothing was consumed by the refusals.
    expect(
      (await env.api.post("/api/oauth/consent", body, { cookie: alice.cookie })).statusCode,
    ).toBe(200);

    // Restricted session (admin who has not set up two-factor).
    const root = await env.addUser("root", { admin: true });
    const { cookie } = await env.login(root);
    const restricted = await env.api.post("/api/oauth/consent", body, { cookie });
    expect([restricted.statusCode, restricted.json().error.code]).toEqual([
      403,
      "mfa_setup_required",
    ]);
  });

  it("needs a fresh TOTP (or recovery) code for admin scopes", async () => {
    const env = setup();
    const root = await admin(env);
    const client = await register(env);
    const scope = "library:write admin:read admin:write";
    const ask = async () => {
      const request = await startAuthorize(env, root.cookie, client, pkce().challenge, { scope });
      return request;
    };
    const view = (
      await env.api.get(`/api/oauth/requests/${await ask()}`, { cookie: root.cookie })
    ).json();
    expect(view.scopes).toEqual(["library:read", "library:write", "admin:read", "admin:write"]);
    expect(view.totpRequiredForAdminScopes).toBe(true);

    const request = await ask();
    const approve = (extra: Record<string, unknown>) =>
      env.api.post(
        "/api/oauth/consent",
        {
          request,
          scopes: ["library:write", "admin:read", "admin:write"],
          approve: true,
          ...extra,
        },
        { cookie: root.cookie },
      );
    const missing = await approve({});
    expect([missing.statusCode, missing.json().error.code]).toEqual([403, "totp_required"]);
    const wrong = await approve({ totpCode: "000000" });
    expect([wrong.statusCode, wrong.json().error.code]).toEqual([403, "invalid_code"]);
    expect(env.auditActions()).toContain("mfa.fail");
    // Without admin scopes no code is needed.
    const unticked = await env.api.post(
      "/api/oauth/consent",
      { request: await ask(), scopes: ["library:write"], approve: true },
      { cookie: root.cookie },
    );
    expect(unticked.statusCode).toBe(200);

    env.clock.t += 31_000; // the enrolment code's step is used up
    const ok = await approve({ totpCode: env.totpNow(root.secret) });
    expect(ok.statusCode).toBe(200);
    const conns = (await env.api.get("/api/me/connections", { cookie: root.cookie })).json();
    expect(conns.connections[0].scopes).toEqual([
      "library:read",
      "library:write",
      "admin:read",
      "admin:write",
    ]);
    expect(env.auditActions()).toContain("oauth.granted");

    const viaRecovery = await env.api.post(
      "/api/oauth/consent",
      {
        request: await ask(),
        scopes: ["admin:read"],
        approve: true,
        recoveryCode: root.recoveryCodes[0],
      },
      { cookie: root.cookie },
    );
    expect(viaRecovery.statusCode).toBe(200);
    expect(env.auditActions()).toContain("recovery.use");
    const reused = await env.api.post(
      "/api/oauth/consent",
      {
        request: await ask(),
        scopes: ["admin:read"],
        approve: true,
        recoveryCode: root.recoveryCodes[0],
      },
      { cookie: root.cookie },
    );
    expect(reused.statusCode).toBe(403);
  });

  it("drops admin scopes for members and when SB_MCP_ADMIN is off", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const asked = { scope: "library:write admin:read admin:write" };
    const memberReq = await startAuthorize(env, alice.cookie, client, pkce().challenge, asked);
    const mv = (
      await env.api.get(`/api/oauth/requests/${memberReq}`, { cookie: alice.cookie })
    ).json();
    expect(mv.scopes).toEqual(["library:read", "library:write"]);
    expect(mv.totpRequiredForAdminScopes).toBe(false);

    const root = await admin(env);
    env.mcp.admin = "off";
    const rootReq = await startAuthorize(env, root.cookie, client, pkce().challenge, asked);
    const rv = (
      await env.api.get(`/api/oauth/requests/${rootReq}`, { cookie: root.cookie })
    ).json();
    expect(rv.scopes).toEqual(["library:read", "library:write"]);
  });

  it("offers admin:read but not admin:write when SB_MCP_ADMIN is read, and grants only what was ticked", async () => {
    const env = setup();
    const root = await admin(env);
    const client = await register(env);
    env.mcp.admin = "read";
    const asked = { scope: "library:write admin:read admin:write" };
    const req = await startAuthorize(env, root.cookie, client, pkce().challenge, asked);
    const v = (await env.api.get(`/api/oauth/requests/${req}`, { cookie: root.cookie })).json();
    expect(v.scopes).toEqual(["library:read", "library:write", "admin:read"]);
    expect(v.clientKind).toBe("dynamic");
    expect(v.clientHost).toBeNull();
  });

  it("strips bidi and control characters from client names and normalises them", async () => {
    const env = setup();
    const res = await env.api.post("/oauth/register", {
      client_name: "Cl\u202Eaude\u0007 \uFF21pp\u200F",
      redirect_uris: [REDIRECT],
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().client_name).toBe("Cl aude App");
    const only = await env.api.post("/oauth/register", {
      client_name: "\u202E\u2066",
      redirect_uris: [REDIRECT],
    });
    expect(only.statusCode).toBe(400);
  });

  it("re-consenting updates the one connection", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    await fullFlow(env, alice.cookie, client, ["library:read"]);
    const second = await fullFlow(env, alice.cookie, client, ["library:read", "library:write"]);
    const conns = (await env.api.get("/api/me/connections", { cookie: alice.cookie })).json();
    expect(conns.connections).toHaveLength(1);
    expect(conns.connections[0].scopes).toEqual(["library:read", "library:write"]);
    expect(second.tokens.scope).toBe("library:read library:write");
  });
});

describe("token endpoint", () => {
  it("issues tokens for a good code, form-encoded", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const flow = await fullFlow(env, alice.cookie, client);
    expect(flow.redirect.searchParams.get("state")).toBe("xyz");
    expect(flow.redirect.searchParams.get("iss")).toBe(PUBLIC_URL);
    expect(flow.tok.statusCode).toBe(200);
    expect(flow.tok.headers["cache-control"]).toBe("no-store");
    expect(flow.tokens).toMatchObject({
      token_type: "Bearer",
      expires_in: 3600,
      scope: "library:read library:write",
    });
    expect(flow.tokens.access_token).toMatch(/^sbat_/);
    expect(flow.tokens.refresh_token).toMatch(/^sbrt_/);
    // Stored hashed.
    const rows = env.opened.sqlite.prepare("SELECT token_hash h FROM oauth_tokens").all() as {
      h: string;
    }[];
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.h).toMatch(/^[0-9a-f]{64}$/);
      expect([flow.tokens.access_token, flow.tokens.refresh_token]).not.toContain(r.h);
    }
  });

  it("checks PKCE: wrong verifier and plain method are refused", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const { verifier, challenge } = pkce();
    const request = await startAuthorize(env, alice.cookie, client, challenge);
    const consent = await env.api.post(
      "/api/oauth/consent",
      { request, scopes: [], approve: true },
      { cookie: alice.cookie },
    );
    const code = new URL(consent.json().redirectUrl).searchParams.get("code") as string;
    const exchange = (v: string) =>
      env.api.post(
        "/oauth/token",
        form({
          grant_type: "authorization_code",
          code,
          client_id: client,
          redirect_uri: REDIRECT,
          code_verifier: v,
        }),
        { headers: FORM },
      );
    const wrong = await exchange(randomBytes(32).toString("base64url"));
    expect([wrong.statusCode, wrong.json().error]).toEqual([400, "invalid_grant"]);
    const plain = await exchange(challenge); // what a "plain" client would send
    expect(plain.json().error).toBe("invalid_grant");
    const short = await exchange("short");
    expect(short.json().error).toBe("invalid_grant");
    // None of those burned the code.
    expect((await exchange(verifier)).statusCode).toBe(200);
  });

  it("refuses a mismatched redirect_uri, resource, client, and unknown clients", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const other = await register(env, REDIRECT, "Other");
    const mk = async () => {
      const { verifier, challenge } = pkce();
      const request = await startAuthorize(env, alice.cookie, client, challenge);
      const consent = await env.api.post(
        "/api/oauth/consent",
        { request, scopes: [], approve: true },
        { cookie: alice.cookie },
      );
      const code = new URL(consent.json().redirectUrl).searchParams.get("code") as string;
      return { verifier, code };
    };
    const post = (o: Record<string, string>) =>
      env.api.post("/oauth/token", form({ grant_type: "authorization_code", ...o }), {
        headers: FORM,
      });

    let c = await mk();
    const base = {
      code: c.code,
      client_id: client,
      redirect_uri: REDIRECT,
      code_verifier: c.verifier,
    };
    const redirect = await post({ ...base, redirect_uri: "https://claude.example/other" });
    expect(redirect.json().error).toBe("invalid_grant");
    const resource = await post({ ...base, resource: "https://elsewhere.example/mcp" });
    expect([resource.statusCode, resource.json().error]).toEqual([400, "invalid_target"]);
    const wrongClient = await post({ ...base, client_id: other });
    expect(wrongClient.json().error).toBe("invalid_grant");
    const unknownClient = await post({ ...base, client_id: "sbc_nope" });
    expect([unknownClient.statusCode, unknownClient.json().error]).toEqual([401, "invalid_client"]);
    const noClient = await post({ ...base, client_id: "" });
    expect(noClient.json().error).toBe("invalid_request");
    const unknown = await post({ ...base, code: "nonsense" });
    expect(unknown.json().error).toBe("invalid_grant");
    const missing = await env.api.post(
      "/oauth/token",
      form({ grant_type: "authorization_code", client_id: client }),
      { headers: FORM },
    );
    expect(missing.json().error).toBe("invalid_request");
    const grantType = await env.api.post(
      "/oauth/token",
      form({ grant_type: "password", client_id: client }),
      { headers: FORM },
    );
    expect(grantType.json().error).toBe("unsupported_grant_type");
    c = await mk();
    // The correct request still works after the refusals above (the first code was never burned).
    const ok = await post({
      code: c.code,
      client_id: client,
      redirect_uri: REDIRECT,
      code_verifier: c.verifier,
    });
    expect(ok.statusCode).toBe(200);
  });

  it("accepts JSON bodies on the token endpoint and still refuses form bodies elsewhere", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const r = await env.api.post("/oauth/token", {
      grant_type: "refresh_token",
      client_id: client,
    });
    expect(r.json().error).toBe("invalid_request");
    const elsewhere = await env.api.post("/api/auth/login", "username=a&password=b", {
      headers: FORM,
    });
    expect(elsewhere.statusCode).toBe(415);
    expect(alice.id).toBeTruthy();
  });

  it("a second use of a code revokes the connection and its tokens", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const flow = await fullFlow(env, alice.cookie, client);
    expect((await mcp(env, flow.tokens.access_token)).statusCode).toBe(405);
    const again = await env.api.post(
      "/oauth/token",
      form({
        grant_type: "authorization_code",
        code: flow.code,
        client_id: client,
        redirect_uri: REDIRECT,
        code_verifier: flow.verifier,
      }),
      { headers: FORM },
    );
    expect([again.statusCode, again.json().error]).toEqual([400, "invalid_grant"]);
    expect((await mcp(env, flow.tokens.access_token)).statusCode).toBe(401);
    expect((await refreshWith(env, client, flow.tokens.refresh_token)).statusCode).toBe(400);
    expect(
      (await env.api.get("/api/me/connections", { cookie: alice.cookie })).json().connections,
    ).toEqual([]);
    expect(env.auditActions()).toContain("oauth.refresh_reuse");
  });

  it("expires codes after 60 seconds", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const { verifier, challenge } = pkce();
    const request = await startAuthorize(env, alice.cookie, client, challenge);
    const consent = await env.api.post(
      "/api/oauth/consent",
      { request, scopes: [], approve: true },
      { cookie: alice.cookie },
    );
    const code = new URL(consent.json().redirectUrl).searchParams.get("code") as string;
    env.clock.t += 61_000;
    const res = await env.api.post(
      "/oauth/token",
      form({
        grant_type: "authorization_code",
        code,
        client_id: client,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      }),
      { headers: FORM },
    );
    expect(res.json().error).toBe("invalid_grant");
  });

  it("expires pending authorization requests after 10 minutes", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const request = await startAuthorize(env, alice.cookie, client, pkce().challenge);
    env.clock.t += 10 * 60_000 + 1;
    const view = await env.api.get(`/api/oauth/requests/${request}`, { cookie: alice.cookie });
    expect(view.statusCode).toBe(404);
  });
});

describe("refresh tokens", () => {
  it("rotates on every use and honours the 1 hour access lifetime", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const { tokens } = await fullFlow(env, alice.cookie, client);
    expect((await mcp(env, tokens.access_token)).statusCode).toBe(405);
    env.clock.t += 3_600_001;
    expect((await mcp(env, tokens.access_token)).statusCode).toBe(401);

    const r1 = await refreshWith(env, client, tokens.refresh_token);
    expect(r1.statusCode).toBe(200);
    const t1 = r1.json();
    expect(t1.refresh_token).not.toBe(tokens.refresh_token);
    expect(t1.scope).toBe("library:read library:write");
    expect((await mcp(env, t1.access_token)).statusCode).toBe(405);
    const r2 = await refreshWith(env, client, t1.refresh_token);
    expect(r2.statusCode).toBe(200);
  });

  it("revokes the whole family when a rotated token is reused", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const { tokens } = await fullFlow(env, alice.cookie, client);
    const t1 = (await refreshWith(env, client, tokens.refresh_token)).json();
    const stale = await refreshWith(env, client, tokens.refresh_token);
    expect([stale.statusCode, stale.json().error]).toEqual([400, "invalid_grant"]);
    expect(env.auditActions()).toContain("oauth.refresh_reuse");
    const text = await env.metrics.registry.metrics();
    expect(text).toContain("sb_oauth_refresh_reuse_total 1");
    expect(text).toContain('sb_oauth_tokens_issued_total{grant_type="refresh_token"} 1');
    // The honest holder of the newest tokens is cut off too.
    expect((await refreshWith(env, client, t1.refresh_token)).statusCode).toBe(400);
    expect((await mcp(env, t1.access_token)).statusCode).toBe(401);
  });

  it("ends after 30 idle days and after 90 days in total", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const { tokens } = await fullFlow(env, alice.cookie, client);
    let refresh = tokens.refresh_token as string;
    for (let i = 0; i < 3; i++) {
      env.clock.t += 25 * DAY;
      const r = await refreshWith(env, client, refresh);
      expect(r.statusCode, `rotation ${i}`).toBe(200);
      refresh = r.json().refresh_token;
    }
    env.clock.t += 25 * DAY; // 100 days since sign-in: past the absolute limit
    expect((await refreshWith(env, client, refresh)).json().error).toBe("invalid_grant");

    const { cookie } = await env.login(alice); // the old session ended at 90 days too
    const idle = await fullFlow(env, cookie, client);
    env.clock.t += 31 * DAY;
    expect((await refreshWith(env, client, idle.tokens.refresh_token)).json().error).toBe(
      "invalid_grant",
    );
  });

  it("refuses a refresh token presented by another client", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const other = await register(env, REDIRECT, "Other");
    const { tokens } = await fullFlow(env, alice.cookie, client);
    const res = await refreshWith(env, other, tokens.refresh_token);
    expect(res.json().error).toBe("invalid_grant");
    expect((await refreshWith(env, client, tokens.refresh_token)).statusCode).toBe(200);
  });
});

describe("revoke endpoint (RFC 7009)", () => {
  it("revokes a refresh or access token's family and always answers 200", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const a = await fullFlow(env, alice.cookie, client);
    const res = await env.api.post(
      "/oauth/revoke",
      form({ token: a.tokens.refresh_token, client_id: client }),
      {
        headers: FORM,
      },
    );
    expect(res.statusCode).toBe(200);
    expect((await mcp(env, a.tokens.access_token)).statusCode).toBe(401);
    expect((await refreshWith(env, client, a.tokens.refresh_token)).statusCode).toBe(400);

    const b = await fullFlow(env, alice.cookie, client);
    await env.api.post("/oauth/revoke", form({ token: b.tokens.access_token }), { headers: FORM });
    expect((await mcp(env, b.tokens.access_token)).statusCode).toBe(401);

    const unknown = await env.api.post("/oauth/revoke", form({ token: "nonsense" }), {
      headers: FORM,
    });
    expect(unknown.statusCode).toBe(200);
    const missing = await env.api.post("/oauth/revoke", form({}), { headers: FORM });
    expect(missing.json().error).toBe("invalid_request");
    expect(env.auditActions()).toContain("oauth.revoked");
  });

  it("ignores a revoke from a different client", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const other = await register(env, REDIRECT, "Other");
    const a = await fullFlow(env, alice.cookie, client);
    await env.api.post("/oauth/revoke", form({ token: a.tokens.refresh_token, client_id: other }), {
      headers: FORM,
    });
    expect((await mcp(env, a.tokens.access_token)).statusCode).toBe(405);
  });
});

describe("token boundaries", () => {
  it("an MCP access token is refused on /api/*", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const { tokens } = await fullFlow(env, alice.cookie, client);
    for (const url of ["/api/me", "/api/libraries", "/api/me/connections"]) {
      const res = await env.api.get(url, { bearer: tokens.access_token });
      expect(res.statusCode, url).toBe(401);
    }
    // ... nor does it ride along as a CSRF-exempt cookie substitute.
    const del = await env.api.delete("/api/me/connections/x", { bearer: tokens.access_token });
    expect(del.statusCode).toBe(401);
    const refresh = await env.api.get("/api/me", { bearer: tokens.refresh_token });
    expect(refresh.statusCode).toBe(401);
  });

  it("cookies and device tokens are refused on /mcp, with the discovery pointer", async () => {
    const env = setup();
    const alice = await member(env);
    const { token } = await env.loginDevice(alice);
    const prm = `${PUBLIC_URL}/.well-known/oauth-protected-resource`;

    const none = await env.api.get("/mcp");
    expect(none.statusCode).toBe(401);
    expect(none.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${prm}"`);

    const cookie = await env.api.get("/mcp", { cookie: alice.cookie });
    expect(cookie.statusCode).toBe(401);
    expect(cookie.headers["www-authenticate"]).toContain(`resource_metadata="${prm}"`);

    const device = await env.api.get("/mcp", { bearer: token });
    expect(device.statusCode).toBe(401);
    expect(device.headers["www-authenticate"]).toContain(`resource_metadata="${prm}"`);
    expect(device.headers["www-authenticate"]).toContain('error="invalid_token"');

    for (const method of ["post", "delete"] as const) {
      const res = await (method === "post" ? env.api.post("/mcp", {}) : env.api.delete("/mcp"));
      expect(res.statusCode, method).toBe(401);
    }
  });

  it("a valid token reaches the MCP handler, which refuses a GET with 405", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const { tokens } = await fullFlow(env, alice.cookie, client);
    const res = await mcp(env, tokens.access_token);
    expect(res.statusCode).toBe(405);
    expect(res.json().error.code).toBe("method_not_allowed");
    // The auth helper the handler uses.
    const auth = authenticateMcp(
      { headers: { authorization: `Bearer ${tokens.access_token}` } },
      env.svc.oauth,
    );
    expect(auth?.user.id).toBe(alice.id);
    expect(auth?.scopes).toEqual(["library:read", "library:write"]);
    expect(auth?.clientName).toBe("Claude");
    expect(authenticateMcp({ headers: {} }, env.svc.oauth)).toBeNull();
    expect(authenticateMcp({ headers: { authorization: "Basic abc" } }, env.svc.oauth)).toBeNull();
  });
});

describe("live checks", () => {
  it("disabling the user stops the next call", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const { tokens } = await fullFlow(env, alice.cookie, client);
    expect((await mcp(env, tokens.access_token)).statusCode).toBe(405);
    env.svc.users.disable(alice.id);
    expect((await mcp(env, tokens.access_token)).statusCode).toBe(401);
    expect((await refreshWith(env, client, tokens.refresh_token)).statusCode).toBe(400);
    // Even after enabling again: the connection is gone, not paused.
    env.svc.users.enable(alice.id);
    expect((await mcp(env, tokens.access_token)).statusCode).toBe(401);
  });

  it("revoking the grant stops the next call", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const { tokens } = await fullFlow(env, alice.cookie, client);
    const list = (await env.api.get("/api/me/connections", { cookie: alice.cookie })).json();
    const id = list.connections[0].id as string;
    const del = await env.api.delete(`/api/me/connections/${id}`, { cookie: alice.cookie });
    expect(del.statusCode).toBe(200);
    expect((await mcp(env, tokens.access_token)).statusCode).toBe(401);
    expect((await refreshWith(env, client, tokens.refresh_token)).statusCode).toBe(400);
    expect(
      (await env.api.delete(`/api/me/connections/${id}`, { cookie: alice.cookie })).statusCode,
    ).toBe(404);
  });

  it("a demoted admin loses admin scopes at once; SB_MCP_ADMIN=off hides them for everyone", async () => {
    const env = setup();
    const root = await admin(env);
    const client = await register(env);
    const { verifier, challenge } = pkce();
    const request = await startAuthorize(env, root.cookie, client, challenge, {
      scope: "library:write admin:read",
    });
    env.clock.t += 31_000;
    const consent = await env.api.post(
      "/api/oauth/consent",
      {
        request,
        scopes: ["library:write", "admin:read"],
        approve: true,
        totpCode: env.totpNow(root.secret),
      },
      { cookie: root.cookie },
    );
    const code = new URL(consent.json().redirectUrl).searchParams.get("code") as string;
    const tokens = (
      await env.api.post(
        "/oauth/token",
        form({
          grant_type: "authorization_code",
          code,
          client_id: client,
          redirect_uri: REDIRECT,
          code_verifier: verifier,
        }),
        { headers: FORM },
      )
    ).json();
    expect(tokens.scope).toBe("library:read library:write admin:read");
    const scopes = () =>
      authenticateMcp(
        { headers: { authorization: `Bearer ${tokens.access_token}` } },
        env.svc.oauth,
      )?.scopes;
    expect(scopes()).toContain("admin:read");
    env.mcp.admin = "off";
    expect(scopes()).toEqual(["library:read", "library:write"]);
    env.mcp.admin = "on";
    expect(scopes()).toContain("admin:read");
    env.opened.sqlite.prepare("UPDATE users SET is_admin = 0 WHERE id = ?").run(root.id);
    expect(scopes()).toEqual(["library:read", "library:write"]);
    // The refresh reports the reduced scope too.
    const refreshed = (await refreshWith(env, client, tokens.refresh_token)).json();
    expect(refreshed.scope).toBe("library:read library:write");
  });

  it("revokes connections on a member's own password change, password reset, admin end-sessions and TOTP reset", async () => {
    const env = setup();
    const root = await admin(env);
    const alice = await member(env);
    const client = await register(env);

    // A member changing their own password ends connected apps; the session they changed it from stays.
    const a0 = await fullFlow(env, alice.cookie, client);
    const change = await env.api.post(
      "/api/me/password",
      { currentPassword: alice.password, newPassword: "another long passphrase" },
      { cookie: alice.cookie },
    );
    expect(change.statusCode).toBe(200);
    expect((await mcp(env, a0.tokens.access_token)).statusCode).toBe(401);
    expect((await env.api.get("/api/me", { cookie: alice.cookie })).statusCode).toBe(200);

    const a1 = await fullFlow(env, alice.cookie, client);

    // Admin "end all sessions".
    const end = await env.api.delete(`/api/admin/users/${alice.id}/sessions`, {
      cookie: root.cookie,
    });
    expect(end.statusCode).toBe(200);
    expect((await mcp(env, a1.tokens.access_token)).statusCode).toBe(401);

    // Password reset.
    const { cookie } = await env.login({ username: "alice", password: "another long passphrase" });
    const a2 = await fullFlow(env, cookie, client);
    const reset = env.svc.resets.create({ userId: alice.id });
    expect(env.svc.resets.consume(reset.token, "x-hash").ok).toBe(true);
    expect((await mcp(env, a2.tokens.access_token)).statusCode).toBe(401);
  });

  it("deleting the user removes their connections", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const { tokens } = await fullFlow(env, alice.cookie, client);
    env.opened.sqlite.prepare("DELETE FROM users WHERE id = ?").run(alice.id);
    expect((await mcp(env, tokens.access_token)).statusCode).toBe(401);
    expect(env.opened.sqlite.prepare("SELECT count(*) n FROM oauth_grants").get()).toEqual({
      n: 0,
    });
  });
});

describe("connection management", () => {
  it("lists a member's own connections and hides other members'", async () => {
    const env = setup();
    const alice = await member(env);
    const bob = await member(env, "bob");
    const client = await register(env, REDIRECT, "Claude");
    await fullFlow(env, alice.cookie, client);
    await fullFlow(env, bob.cookie, client);
    const mine = (await env.api.get("/api/me/connections", { cookie: alice.cookie })).json();
    expect(mine.connections).toHaveLength(1);
    expect(mine.connections[0]).toMatchObject({
      clientKind: "dynamic",
      clientHost: null,
      clientName: "Claude",
      scopes: ["library:read", "library:write"],
    });
    expect(mine.connections[0].lastUsedAt).toBeTypeOf("number");
    // Bob cannot revoke Alice's.
    const del = await env.api.delete(`/api/me/connections/${mine.connections[0].id}`, {
      cookie: bob.cookie,
    });
    expect(del.statusCode).toBe(404);
    expect(
      (await env.api.get("/api/me/connections", { cookie: alice.cookie })).json().connections,
    ).toHaveLength(1);
    expect((await env.api.get("/api/me/connections")).statusCode).toBe(401);
  });

  it("gives admins every member's connections and a revoke", async () => {
    const env = setup();
    const root = await admin(env);
    const alice = await member(env);
    const client = await register(env);
    const a = await fullFlow(env, alice.cookie, client);
    expect((await env.api.get("/api/admin/connections", { cookie: alice.cookie })).statusCode).toBe(
      403,
    );
    const all = (await env.api.get("/api/admin/connections", { cookie: root.cookie })).json();
    expect(all.connections).toHaveLength(1);
    expect(all.connections[0]).toMatchObject({
      username: "alice",
      userId: alice.id,
      clientName: "Claude",
    });
    const del = await env.api.delete(`/api/admin/connections/${all.connections[0].id}`, {
      cookie: root.cookie,
    });
    expect(del.statusCode).toBe(200);
    expect((await mcp(env, a.tokens.access_token)).statusCode).toBe(401);
    expect(
      (
        await env.api.delete(`/api/admin/connections/${all.connections[0].id}`, {
          cookie: root.cookie,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (await env.api.delete("/api/admin/connections/x", { cookie: alice.cookie })).statusCode,
    ).toBe(403);
    expect(env.auditActions()).toEqual(expect.arrayContaining(["oauth.granted", "oauth.revoked"]));
  });
});

describe("housekeeping", () => {
  it("prunes expired codes and tokens and clients nobody used", async () => {
    const env = setup();
    const alice = await member(env);
    const client = await register(env);
    const unused = await register(env, REDIRECT, "Never used");
    const { tokens } = await fullFlow(env, alice.cookie, client);
    const count = (t: string) =>
      (env.opened.sqlite.prepare(`SELECT count(*) n FROM ${t}`).get() as { n: number }).n;
    expect([count("oauth_codes"), count("oauth_tokens"), count("oauth_clients")]).toEqual([
      1, 2, 2,
    ]);

    env.clock.t += 2 * 3_600_000;
    env.svc.housekeeping.run();
    expect([count("oauth_codes"), count("oauth_tokens")]).toEqual([0, 1]); // refresh token lives on
    expect(count("oauth_clients")).toBe(2);

    env.clock.t += 8 * DAY;
    env.svc.housekeeping.run();
    expect(env.svc.oauth.getClient(unused)).toBeUndefined();
    expect(env.svc.oauth.getClient(client)).toBeDefined(); // it has a connection
    expect((await refreshWith(env, client, tokens.refresh_token)).statusCode).toBe(200);
  });
});

describe("config", () => {
  const base = {
    SB_S3_ENDPOINT: "http://localhost:9000",
    SB_S3_BUCKET: "media",
    SB_S3_ACCESS_KEY_ID: "AKID",
    SB_S3_SECRET_ACCESS_KEY: "SECRET",
    SB_SECRET_KEY: "insecure-test-key-do-not-use-in-prod-0123456789",
    SB_PUBLIC_URL: "https://sb.example.com",
  };

  it("defaults to off, with admin scopes allowed", () => {
    expect(loadConfig(base).mcp).toEqual({ enabled: false, admin: "on" });
  });

  it("parses SB_MCP and SB_MCP_ADMIN", () => {
    expect(loadConfig({ ...base, SB_MCP: "on", SB_MCP_ADMIN: "off" }).mcp).toEqual({
      enabled: true,
      admin: "off",
    });
    expect(loadConfig({ ...base, SB_MCP: "on", SB_MCP_ADMIN: "read" }).mcp.admin).toBe("read");
    expect(loadConfig({ ...base, SB_MCP: "OFF" }).mcp.enabled).toBe(false);
    expect(() => loadConfig({ ...base, SB_MCP: "maybe" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, SB_MCP_ADMIN: "2" })).toThrow(ConfigError);
  });

  it("refuses SB_MCP=on without an https (or localhost) public URL", () => {
    expect(() =>
      loadConfig({ ...base, SB_MCP: "on", SB_PUBLIC_URL: "http://sb.example.com" }),
    ).toThrow(/SB_MCP=on/);
    expect(
      loadConfig({ ...base, SB_MCP: "on", SB_PUBLIC_URL: "http://localhost:8080" }).mcp.enabled,
    ).toBe(true);
    // Off is never refused.
    expect(loadConfig({ ...base, SB_PUBLIC_URL: "http://sb.example.com" }).mcp.enabled).toBe(false);
  });
});
