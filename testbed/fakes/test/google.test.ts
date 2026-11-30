import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { after, before, describe, it } from "node:test";
import { type Running, startFakes } from "./helpers.ts";

let r: Running;
let G: string; // https://fakes.testbed/google stand-in: the loopback base
const CLIENT = "testbed-client-id.apps.googleusercontent.com";
const SECRET = "testbed-client-secret";
const REDIRECT = "http://127.0.0.1:53682/cb";
const FILE = "https://www.googleapis.com/auth/drive.file";
const FULL = "https://www.googleapis.com/auth/drive";
const RO = "https://www.googleapis.com/auth/drive.readonly";

before(async () => {
  r = await startFakes();
  G = `${r.base}/google`;
  r.config.googleBase = G;
});
after(() => r.stop());

const pkce = () => {
  const verifier = `v${Math.random().toString(36).slice(2)}${"x".repeat(40)}`;
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

function authUrl(o: { scope?: string; challenge: string; state?: string; extra?: Record<string, string> }) {
  const q = new URLSearchParams({
    client_id: CLIENT,
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: o.scope ?? FULL,
    access_type: "offline",
    prompt: "consent",
    code_challenge: o.challenge,
    code_challenge_method: "S256",
    state: o.state ?? "st-1",
    ...o.extra,
  });
  return `${G}/o/oauth2/v2/auth?${q}`;
}

/** Skip the consent page (auto=1) and return the redirect's query. */
async function autoCode(scope = FULL, challenge = ""): Promise<{ code: string; verifier: string }> {
  const p = pkce();
  const res = await fetch(authUrl({ scope, challenge: challenge || p.challenge, extra: { auto: "1" } }), {
    redirect: "manual",
  });
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("location") as string);
  assert.equal(`${loc.origin}${loc.pathname}`, REDIRECT);
  assert.equal(loc.searchParams.get("state"), "st-1");
  return { code: loc.searchParams.get("code") as string, verifier: p.verifier };
}

const form = (body: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(body),
});

async function tokenFor(scope = FULL) {
  const { code, verifier } = await autoCode(scope);
  const res = await fetch(
    `${G}/token`,
    form({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: CLIENT,
      client_secret: SECRET,
    }),
  );
  assert.equal(res.status, 200);
  return (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    scope: string;
    expires_in: number;
    token_type: string;
  };
}

const ctl = async (what: string, body: unknown = {}) =>
  fetch(`${r.base}/__control/google/${what}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const reset = () => fetch(`${r.base}/__control/reset`, { method: "POST" });

const drive = (path: string, tok: string, init: RequestInit = {}) =>
  fetch(`${G}/drive/v3${path}`, {
    ...init,
    headers: { authorization: `Bearer ${tok}`, ...(init.headers ?? {}) },
  });
const djson = async (path: string, tok: string, init: RequestInit = {}) =>
  (await drive(path, tok, init)).json() as Promise<any>;

/** GET with an arbitrary Host header (fetch forbids setting it). */
function getWithHost(url: string, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = request(
      { host: u.hostname, port: u.port, path: u.pathname + u.search, headers: { host } },
      (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("consent page", () => {
  it("renders account and scopes with a relative form action, whatever the Host", async () => {
    for (const host of [`127.0.0.1:${new URL(r.base).port}`, "testbed.tail1234.ts.net:8443", "evil.test"]) {
      const { status, body } = await getWithHost(authUrl({ challenge: pkce().challenge, scope: `${FILE} ${RO}` }), host);
      assert.equal(status, 200);
      assert.match(body, /testbed\.user@example\.test/);
      assert.match(body, /Testbed User/);
      assert.match(body, /drive\.file/);
      assert.match(body, />Allow</);
      const actions = [...body.matchAll(/\baction="([^"]*)"/g)].map((m) => m[1]);
      assert.deepEqual(actions, [""], "form action must be relative (empty)");
      // Nothing browser-visible may carry an absolute URL or the configured server-side base.
      assert.doesNotMatch(body, /(?:href|src|action)\s*=\s*["']?(?:https?:)?\/\//i);
      assert.doesNotMatch(body, /fakes\.testbed/);
      assert.ok(!body.includes(G));
    }
  });

  it("Allow posts back to the same URL and 302s to redirect_uri with code and state", async () => {
    const p = pkce();
    const url = authUrl({ challenge: p.challenge, state: "abc 123" });
    const res = await fetch(url, { ...form({ decision: "allow" }), redirect: "manual" });
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get("location") as string);
    assert.ok(loc.searchParams.get("code"));
    assert.equal(loc.searchParams.get("state"), "abc 123");
    const deny = await fetch(url, { ...form({ decision: "deny" }), redirect: "manual" });
    const d = new URL(deny.headers.get("location") as string);
    assert.equal(d.searchParams.get("error"), "access_denied");
    assert.equal(d.searchParams.get("state"), "abc 123");
  });

  it("validates the request", async () => {
    const c = pkce().challenge;
    const bad = (u: string) => fetch(u, { redirect: "manual" });
    assert.equal((await bad(authUrl({ challenge: c, extra: { client_id: "nope" } }))).status, 400);
    assert.equal((await bad(authUrl({ challenge: c, extra: { redirect_uri: "javascript:x" } }))).status, 400);
    const err = async (extra: Record<string, string>, scope?: string, challenge = c) => {
      const res = await bad(authUrl({ challenge, scope, extra }));
      assert.equal(res.status, 302);
      return new URL(res.headers.get("location") as string).searchParams.get("error");
    };
    assert.equal(await err({ response_type: "token" }), "unsupported_response_type");
    assert.equal(await err({}, "https://example.test/evil"), "invalid_scope");
    assert.equal(await err({ code_challenge_method: "plain" }), "invalid_request");
    assert.equal(await err({ access_type: "sideways" }), "invalid_request");
    assert.equal(await err({ prompt: "banana" }), "invalid_request");
    assert.equal(await err({ code_challenge: "" }, undefined, ""), "invalid_request");
  });

  it("FAKES_GOOGLE_AUTO_CONSENT=1 skips the page", async () => {
    const auto = await startFakes({ FAKES_GOOGLE_AUTO_CONSENT: "1" });
    try {
      const res = await fetch(`${auto.base}/google/o/oauth2/v2/auth?${new URL(authUrl({ challenge: pkce().challenge })).searchParams}`, {
        redirect: "manual",
      });
      assert.equal(res.status, 302);
      assert.ok(new URL(res.headers.get("location") as string).searchParams.get("code"));
    } finally {
      await auto.stop();
    }
  });
});

describe("oauth tokens", () => {
  it("code + PKCE, refresh and revoke", async () => {
    await reset();
    const t = await tokenFor(`${FILE} ${RO}`);
    assert.match(t.access_token, /^ya29\./);
    assert.equal(t.token_type, "Bearer");
    assert.equal(t.expires_in, 3600);
    assert.equal(t.scope, `${FILE} ${RO}`);
    assert.ok(t.refresh_token);
    assert.equal((await drive("/about?fields=user", t.access_token)).status, 200);

    // refresh
    const rf = await fetch(`${G}/token`, form({ grant_type: "refresh_token", refresh_token: t.refresh_token as string, client_id: CLIENT, client_secret: SECRET }));
    assert.equal(rf.status, 200);
    const t2 = (await rf.json()) as any;
    assert.notEqual(t2.access_token, t.access_token);
    assert.equal(t2.refresh_token, undefined);
    assert.equal((await drive("/about", t2.access_token)).status, 200);

    // wrong secret / wrong client
    const badSecret = await fetch(`${G}/token`, form({ grant_type: "refresh_token", refresh_token: t.refresh_token as string, client_id: CLIENT, client_secret: "x" }));
    assert.equal(badSecret.status, 401);
    assert.equal(((await badSecret.json()) as any).error, "invalid_client");

    // revoke: the refresh token and the access tokens of its grant die
    const rv = await fetch(`${G}/revoke`, form({ token: t.refresh_token as string }));
    assert.equal(rv.status, 200);
    const again = await fetch(`${G}/token`, form({ grant_type: "refresh_token", refresh_token: t.refresh_token as string, client_id: CLIENT, client_secret: SECRET }));
    assert.equal(again.status, 400);
    assert.equal(((await again.json()) as any).error, "invalid_grant");
    assert.equal((await drive("/about", t2.access_token)).status, 401);
    assert.equal((await fetch(`${G}/revoke`, form({ token: "nonsense" }))).status, 400);
  });

  it("rejects a wrong verifier, a reused code and a different redirect_uri", async () => {
    const { code, verifier } = await autoCode();
    const exch = (c: string, v: string, ru = REDIRECT) =>
      fetch(`${G}/token`, form({ grant_type: "authorization_code", code: c, code_verifier: v, redirect_uri: ru, client_id: CLIENT, client_secret: SECRET }));
    assert.equal((await exch(code, "wrong-verifier")).status, 400);
    // a failed exchange burns the code
    assert.equal((await exch(code, verifier)).status, 400);
    const second = await autoCode();
    assert.equal((await exch(second.code, second.verifier, "http://127.0.0.1:1/other")).status, 400);
    const third = await autoCode();
    assert.equal((await exch(third.code, third.verifier)).status, 200);
    assert.equal((await exch(third.code, third.verifier)).status, 400);
  });

  it("access_type=online returns no refresh token", async () => {
    const p = pkce();
    const res = await fetch(authUrl({ challenge: p.challenge, extra: { auto: "1", access_type: "online" } }), { redirect: "manual" });
    const code = new URL(res.headers.get("location") as string).searchParams.get("code") as string;
    const tok = (await (await fetch(`${G}/token`, form({ grant_type: "authorization_code", code, code_verifier: p.verifier, redirect_uri: REDIRECT, client_id: CLIENT, client_secret: SECRET }))).json()) as any;
    assert.equal(tok.refresh_token, undefined);
  });
});

describe("service-account key storage", () => {
  it("is generated on first start, 0600, and reused on the next start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sbfakes-test-keydir-"));
    try {
      const file = join(dir, "google-service-account.json");
      const a = await startFakes({ FAKES_STATE_DIR: dir });
      const first = await (await fetch(`${a.base}/__control/google/service-account.json`)).text();
      await a.stop();
      assert.equal(readFileSync(file, "utf8"), first);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      const k1 = JSON.parse(first);
      assert.equal(k1.client_email, "sb-testbed@sb-testbed-project.iam.gserviceaccount.com");
      assert.equal(k1.private_key_id, "testbed-key-0001");
      assert.equal(k1.client_id, "100000000000000000001");
      assert.match(k1.private_key, /^-----BEGIN PRIVATE KEY-----/);

      const b = await startFakes({ FAKES_STATE_DIR: dir });
      try {
        const k2 = (await (await fetch(`${b.base}/__control/google/service-account.json`)).json()) as any;
        assert.equal(k2.private_key_id, k1.private_key_id);
        assert.equal(k2.private_key, k1.private_key);
      } finally {
        await b.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the downloaded key is accepted by the JWT grant, and a new state dir means a new key", async () => {
    const a = await startFakes();
    const b = await startFakes();
    try {
      a.config.googleBase = `${a.base}/google`;
      const key = (await (await fetch(`${a.base}/__control/google/service-account.json`)).json()) as any;
      const other = (await (await fetch(`${b.base}/__control/google/service-account.json`)).json()) as any;
      assert.notEqual(key.private_key, other.private_key);
      const enc = (x: unknown) => Buffer.from(JSON.stringify(x)).toString("base64url");
      const iat = Math.floor(Date.now() / 1000);
      const data = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({ iss: key.client_email, scope: FULL, aud: `${a.base}/google/token`, iat, exp: iat + 3600 })}`;
      const jwt = `${data}.${createSign("RSA-SHA256").update(data).sign(key.private_key).toString("base64url")}`;
      const ok = await fetch(`${a.base}/google/token`, form({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }));
      assert.equal(ok.status, 200);
      // the other instance has a different keypair, so the same JWT is refused
      b.config.googleBase = `${b.base}/google`;
      const bad = await fetch(`${b.base}/google/token`, form({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt.replace(`${a.base}/google`, `${b.base}/google`) }));
      assert.equal(bad.status, 400);
    } finally {
      await a.stop();
      await b.stop();
    }
  });

  it("state never contains the private key", async () => {
    assert.ok(!(await (await fetch(`${r.base}/__control/state`)).text()).includes("PRIVATE KEY"));
  });
});

describe("service account", () => {
  let key: any;
  before(async () => {
    const res = await fetch(`${r.base}/__control/google/service-account.json`);
    assert.equal(res.status, 200);
    key = await res.json();
  });
  const jwt = (o: { pem?: string; aud?: string; iss?: string; scope?: string } = {}) => {
    const b = (x: unknown) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
    const iat = Math.floor(Date.now() / 1000);
    const data = `${b({ alg: "RS256", typ: "JWT" })}.${b({ iss: o.iss ?? key.client_email, scope: o.scope ?? FULL, aud: o.aud ?? `${G}/token`, iat, exp: iat + 3600 })}`;
    return `${data}.${createSign("RSA-SHA256").update(data).sign(o.pem ?? key.private_key).toString("base64url")}`;
  };
  const grant = (assertion: string) => fetch(`${G}/token`, form({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }));

  it("key file is the standard shape and marked test-only", () => {
    assert.equal(key.type, "service_account");
    for (const k of ["project_id", "private_key_id", "private_key", "client_email", "token_uri"]) assert.ok(key[k], k);
    assert.equal(key.token_uri, "https://fakes.testbed/google/token"); // from FAKES_PUBLIC_GOOGLE_BASE
    assert.match(key._testbed_warning, /TEST-ONLY/);
  });

  it("verifies the JWT and issues a token without a refresh token", async () => {
    const res = await grant(jwt());
    assert.equal(res.status, 200);
    const t = (await res.json()) as any;
    assert.equal(t.token_type, "Bearer");
    assert.equal(t.refresh_token, undefined);
    const about = await djson("/about", t.access_token);
    assert.equal(about.user.emailAddress, key.client_email);
  });

  it("rejects a bad signature, wrong issuer and wrong audience", async () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    for (const bad of [jwt({ pem: other }), jwt({ iss: "x@y.iam.gserviceaccount.com" }), jwt({ aud: "https://evil.example.test/token" }), "a.b.c", "junk"]) {
      const res = await grant(bad);
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as any).error, "invalid_grant");
    }
  });

  it("cannot create files in My Drive (no quota) but can in the shared drive", async () => {
    const t = (await (await grant(jwt())).json()) as any;
    const mk = (parent: string) => drive("/files?supportsAllDrives=true", t.access_token, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "x", mimeType: "application/vnd.google-apps.folder", parents: [parent] }) });
    const mine = await mk("testbed-root-soundbucket-test");
    assert.equal(mine.status, 403);
    assert.equal(((await mine.json()) as any).error.errors[0].reason, "storageQuotaExceeded");
    assert.equal((await mk("testbed-shared-soundbucket")).status, 200);
  });
});

describe("drive", () => {
  const ROOT = "testbed-root-soundbucket-test";
  let tok: string;
  before(async () => {
    await reset();
    tok = (await tokenFor(FULL)).access_token;
  });

  it("about", async () => {
    const a = await djson("/about?fields=user(emailAddress,permissionId,displayName),storageQuota", tok);
    assert.deepEqual(a.user, { emailAddress: "testbed.user@example.test", permissionId: "11223344556677889900", displayName: "Testbed User" });
    assert.ok(a.storageQuota.limit);
  });

  it("lists by parent and by name, with a field mask", async () => {
    const q = (s: string) => `/files?q=${encodeURIComponent(s)}&fields=${encodeURIComponent("nextPageToken,files(id,name,mimeType,parents)")}&supportsAllDrives=true`;
    const top = await djson(q(`'${ROOT}' in parents and trashed=false`), tok);
    assert.deepEqual(top.files.map((f: any) => f.name).sort(), ["Audiobooks", "Music", "Podcasts"]);
    assert.ok(top.files.every((f: any) => f.mimeType === "application/vnd.google-apps.folder" && f.parents[0] === ROOT));
    const pod = top.files.find((f: any) => f.name === "Podcasts");
    const shows = await djson(q(`'${pod.id}' in parents and trashed=false`), tok);
    assert.deepEqual(shows.files.map((f: any) => f.name).sort(), ["Slow River Stories", "The Fictional Hour"]);
    const root = await djson(q("'root' in parents and trashed = false and mimeType = 'application/vnd.google-apps.folder'"), tok);
    assert.deepEqual(root.files.map((f: any) => f.name), ["SoundBucket Test"]);
    const shared = await djson(q("sharedWithMe and mimeType = 'application/vnd.google-apps.folder' and trashed = false"), tok);
    assert.deepEqual(shared.files.map((f: any) => f.name), ["SoundBucket Test"]);
    const paged = await djson(`/files?q=${encodeURIComponent(`'${ROOT}' in parents`)}&pageSize=2`, tok);
    assert.equal(paged.files.length, 2);
    assert.ok(paged.nextPageToken);
  });

  it("shared drive: drives.list and corpora=drive", async () => {
    const d = await djson("/drives?pageSize=100", tok);
    assert.deepEqual(d.drives, [{ id: "testbed-shared-drive", name: "Testbed Shared Drive" }]);
    const f = await djson(`/files?corpora=drive&driveId=testbed-shared-drive&includeItemsFromAllDrives=true&supportsAllDrives=true&q=${encodeURIComponent("'testbed-shared-drive' in parents")}`, tok);
    assert.deepEqual(f.files.map((x: any) => x.name), ["SoundBucket Shared"]);
  });

  async function findMp3() {
    const all = await djson(`/files?q=${encodeURIComponent("trashed=false")}&fields=${encodeURIComponent("files(id,name,size,md5Checksum,mimeType)")}&pageSize=1000`, tok);
    const f = all.files.find((x: any) => x.name === "01 - Low Tide Signal.mp3");
    assert.ok(f);
    return f;
  }

  it("serves media with Range, open and suffix ranges, 416 and HEAD", async () => {
    const f = await findMp3();
    const size = Number(f.size);
    assert.ok(size > 1000);
    const full = await drive(`/files/${f.id}?alt=media`, tok);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.equal(full.headers.get("content-type"), "audio/mpeg");
    const all = Buffer.from(await full.arrayBuffer());
    assert.equal(all.length, size);
    assert.equal(createHash("md5").update(all).digest("hex"), f.md5Checksum);
    assert.equal(all.subarray(0, 3).toString("latin1"), "ID3");
    const part = await drive(`/files/${f.id}?alt=media`, tok, { headers: { range: "bytes=10-99" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes 10-99/${size}`);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), all.subarray(10, 100));
    const open = await drive(`/files/${f.id}?alt=media`, tok, { headers: { range: `bytes=${size - 5}-` } });
    assert.equal(open.status, 206);
    assert.deepEqual(Buffer.from(await open.arrayBuffer()), all.subarray(size - 5));
    const suffix = await drive(`/files/${f.id}?alt=media`, tok, { headers: { range: "bytes=-7" } });
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), all.subarray(size - 7));
    assert.equal((await drive(`/files/${f.id}?alt=media`, tok, { headers: { range: `bytes=${size + 10}-` } })).status, 416);
    const head = await drive(`/files/${f.id}?alt=media`, tok, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(size));
    assert.equal((await drive("/files/nope?fields=id", tok)).status, 404);
  });

  it("resumable upload in 2 chunks, Location absolute on the public base", async () => {
    const total = 256 * 1024 + 1234;
    const data = Buffer.alloc(total, 7);
    const start = await fetch(`${G}/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,size,md5Checksum,parents`, {
      method: "POST",
      headers: { authorization: `Bearer ${tok}`, "content-type": "application/json; charset=UTF-8", "x-upload-content-length": String(total) },
      body: JSON.stringify({ name: "up.bin", parents: [ROOT], mimeType: "application/octet-stream", appProperties: { sb: "1" } }),
    });
    assert.equal(start.status, 200);
    const loc = start.headers.get("location") as string;
    assert.ok(loc.startsWith(`${G}/upload/drive/v3/files?`), loc);
    assert.ok(new URL(loc).searchParams.get("upload_id"));
    const put = (a: number, b: number) =>
      fetch(loc, { method: "PUT", redirect: "manual", headers: { authorization: `Bearer ${tok}`, "content-range": `bytes ${a}-${b}/${total}` }, body: data.subarray(a, b + 1) });
    const c1 = await put(0, 256 * 1024 - 1);
    assert.equal(c1.status, 308);
    assert.equal(c1.headers.get("range"), `bytes=0-${256 * 1024 - 1}`);
    const status = await fetch(loc, { method: "PUT", redirect: "manual", headers: { authorization: `Bearer ${tok}`, "content-range": `bytes */${total}` } });
    assert.equal(status.status, 308);
    assert.equal(status.headers.get("range"), `bytes=0-${256 * 1024 - 1}`);
    const c2 = await put(256 * 1024, total - 1);
    assert.equal(c2.status, 200);
    const file = (await c2.json()) as any;
    assert.equal(file.name, "up.bin");
    assert.equal(file.size, String(total));
    assert.deepEqual(file.parents, [ROOT]);
    assert.equal(file.md5Checksum, createHash("md5").update(data).digest("hex"));
    const back = await drive(`/files/${file.id}?alt=media`, tok);
    assert.deepEqual(Buffer.from(await back.arrayBuffer()), data);
    // create folder + PATCH (rename, move, trash)
    const folder = await djson("/files?fields=id,name,parents", tok, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "f", mimeType: "application/vnd.google-apps.folder", parents: [ROOT] }) });
    const moved = await djson(`/files/${file.id}?addParents=${folder.id}&removeParents=${ROOT}&fields=id,name,parents`, tok, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "renamed.bin" }) });
    assert.deepEqual(moved.parents, [folder.id]);
    assert.equal(moved.name, "renamed.bin");
    const trashed = await djson(`/files/${file.id}?fields=id,trashed`, tok, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ trashed: true }) });
    assert.equal(trashed.trashed, true);
  });

  it("changes feed reports a control-added file", async () => {
    const { startPageToken } = await djson("/changes/startPageToken?supportsAllDrives=true", tok);
    const empty = await djson(`/changes?pageToken=${startPageToken}`, tok);
    assert.deepEqual(empty.changes, []);
    assert.ok(empty.newStartPageToken);
    const add = await ctl("file", { name: "fresh.mp3", parent: "Podcasts/The Fictional Hour", seconds: 2 });
    assert.equal(add.status, 200);
    const added = (await add.json()) as any;
    assert.equal(added.file.name, "fresh.mp3");
    const page = await djson(`/changes?pageToken=${startPageToken}&fields=${encodeURIComponent("nextPageToken,newStartPageToken,changes(removed,fileId,file(id,name,parents,size))")}`, tok);
    assert.equal(page.changes.length, 1);
    assert.equal(page.changes[0].fileId, added.file.id);
    assert.equal(page.changes[0].file.name, "fresh.mp3");
    assert.equal(page.changes[0].removed, false);
    const next = await djson(`/changes?pageToken=${page.newStartPageToken}`, tok);
    assert.deepEqual(next.changes, []);
    assert.equal((await ctl("file", { name: "x", parent: "No/Such" })).status, 404);
    assert.equal((await ctl("file", {})).status, 400);
    // a file added with text, under a folder id
    const rootAdd = (await (await ctl("file", { name: "n.txt", text: "hello", parent: ROOT })).json()) as any;
    assert.equal(rootAdd.file.size, "5");
  });
});

describe("faults", () => {
  let tok: string;
  before(async () => {
    await reset();
    tok = (await tokenFor(FULL)).access_token;
  });
  it("429 rateLimitExceeded once, then normal", async () => {
    assert.equal((await ctl("fault", { preset: "rate_limit" })).status, 200);
    const a = await drive("/about", tok);
    assert.equal(a.status, 429);
    assert.equal(((await a.json()) as any).error.errors[0].reason, "rateLimitExceeded");
    assert.equal((await drive("/about", tok)).status, 200);
  });
  it("times, match and Retry-After headers", async () => {
    await ctl("fault", { status: 503, times: 2, match: "^GET /drive/v3/files/", headers: { "retry-after": "3" } });
    assert.equal((await drive("/about", tok)).status, 200);
    const f1 = await drive("/files/testbed-root-soundbucket-test?fields=id", tok);
    assert.equal(f1.status, 503);
    assert.equal(f1.headers.get("retry-after"), "3");
    assert.equal((await drive("/files/testbed-root-soundbucket-test?fields=id", tok)).status, 503);
    assert.equal((await drive("/files/testbed-root-soundbucket-test?fields=id", tok)).status, 200);
  });
  it("expired token and quota exceeded", async () => {
    await ctl("fault", { preset: "expired_token" });
    const e = await drive("/about", tok);
    assert.equal(e.status, 401);
    assert.equal(((await e.json()) as any).error.errors[0].reason, "authError");
    await ctl("fault", { preset: "quota_exceeded" });
    const q = await drive("/about", tok);
    assert.equal(q.status, 403);
    assert.equal(((await q.json()) as any).error.errors[0].reason, "quotaExceeded");
    await ctl("fault", { preset: "storage_full" });
    assert.equal(((await (await drive("/about", tok)).json()) as any).error.errors[0].reason, "storageQuotaExceeded");
    assert.equal((await drive("/about", tok)).status, 200);
  });
  it("expire-tokens makes real 401s; revoke-grants kills refresh", async () => {
    const t = await tokenFor();
    await ctl("expire-tokens");
    assert.equal((await drive("/about", t.access_token)).status, 401);
    await ctl("revoke-grants");
    const rf = await fetch(`${G}/token`, form({ grant_type: "refresh_token", refresh_token: t.refresh_token as string, client_id: CLIENT, client_secret: SECRET }));
    assert.equal(rf.status, 400);
  });
  it("rejects bad fault bodies and unknown controls", async () => {
    assert.equal((await ctl("fault", { preset: "nope" })).status, 400);
    assert.equal((await ctl("fault", {})).status, 400);
    assert.equal((await ctl("fault", { status: 500, match: "(" })).status, 400);
    assert.equal((await ctl("bogus")).status, 404);
  });
});

describe("state and reset", () => {
  it("state shows google without full tokens or secrets; reset restores", async () => {
    await reset();
    const t = await tokenFor(FULL);
    const added = (await (await ctl("file", { name: "temp.mp3", seconds: 1 })).json()) as any;
    const { startPageToken } = await djson("/changes/startPageToken", t.access_token);
    const text = await (await fetch(`${r.base}/__control/state`)).text();
    for (const secret of [t.access_token, t.refresh_token as string, SECRET])
      assert.ok(!text.includes(secret), "state must not contain full secrets");
    assert.ok(!text.includes("BEGIN PRIVATE KEY"));
    const g = JSON.parse(text).google;
    assert.equal(g.enabled, true);
    assert.equal(g.tokens.accessTokensLive, 1);
    assert.equal(g.tokens.refreshTokens, 1);
    assert.ok(g.files.some((f: any) => f.name === "temp.mp3"));
    assert.equal(g.serviceAccount.email, "sb-testbed@sb-testbed-project.iam.gserviceaccount.com");

    await ctl("fault", { preset: "rate_limit" });
    const res = (await (await reset()).json()) as any;
    assert.ok(res.reset.some((x: string) => /google/.test(x)));
    const after = JSON.parse(await (await fetch(`${r.base}/__control/state`)).text()).google;
    assert.ok(!after.files.some((f: any) => f.id === added.file.id));
    assert.equal(after.tokens.accessTokensLive, 0);
    assert.deepEqual(after.faults, []);
    assert.equal((await drive("/about", t.access_token)).status, 401);
    const t2 = await tokenFor(FULL);
    assert.equal((await drive("/about", t2.access_token)).status, 200);
    assert.equal((await drive(`/changes?pageToken=${startPageToken}`, t2.access_token)).status, 410);
  });

  it("unknown /google paths 404", async () => {
    assert.equal((await fetch(`${G}/nope`)).status, 404);
  });
});
