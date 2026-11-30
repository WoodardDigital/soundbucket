// Shared helpers for the test bed: paths, persisted settings, the compose wrapper, TOTP and a tiny
// HTTP client. No dependencies beyond Node itself.
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const TESTBED_DIR = fileURLToPath(new URL(".", import.meta.url));
export const ROOT = join(TESTBED_DIR, "..");
export const STATE_DIR = join(TESTBED_DIR, ".state");
export const SETTINGS_FILE = join(STATE_DIR, "settings.json");
export const ENV_FILE = join(STATE_DIR, "testbed.env");
export const CREDENTIALS_FILE = join(STATE_DIR, "credentials.json");
export const CA_FILE = join(STATE_DIR, "ca.crt");
export const CATALOG_FILE = join(TESTBED_DIR, "fakes", "catalog.json");

export const PROJECT = process.env.TESTBED_PROJECT || "sbtestbed";

/**
 * Test-bed secrets: random per bed, generated at the first `up`, kept in .state/settings.json (0600) and
 * passed to compose through the env file. Nothing secret-shaped is committed.
 */
const SECRET_KEYS = [
  "secretKey",
  "metricsToken",
  "lidarrApiKey",
  "lidarrWebhookPassword",
  "googleClientSecret",
];
export function testbedSecrets() {
  return readJson(SETTINGS_FILE)?.secrets ?? {};
}

export function ensureStateDir() {
  mkdirSync(STATE_DIR, { recursive: true });
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  ensureStateDir();
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export function loadCatalog() {
  return JSON.parse(readFileSync(CATALOG_FILE, "utf8"));
}

/** The machine's LAN IPv4 address: first non-internal address of a physical-looking interface. */
export function detectLanIp() {
  const skip = /^(lo|docker|br-|veth|podman|cni|virbr|tailscale|tun|tap|wg|zt)/;
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    if (skip.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal) return a.address;
    }
  }
  return null;
}

export function portFree(port) {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "0.0.0.0", () => s.close(() => resolve(true)));
  });
}

const PORTS = [
  ["port", "TESTBED_PORT", 8080],
  ["tlsPort", "TESTBED_TLS_PORT", 8443],
  ["s3TlsPort", "TESTBED_S3_TLS_PORT", 9443],
  ["minioPort", "TESTBED_MINIO_PORT", 9300],
  ["consolePort", "TESTBED_CONSOLE_PORT", 9301],
  ["fakesPort", "TESTBED_FAKES_PORT", 9100],
];

/**
 * Settings of this bed (host, ports). Chosen once at the first `up` and kept in .state/settings.json so
 * later commands (and a running bed) agree. An explicit env var always wins; an unset port that is busy
 * moves to the next free one.
 */
export async function resolveSettings({ fresh = false } = {}) {
  const saved = fresh ? null : readJson(SETTINGS_FILE);
  const s = { ...(saved ?? {}) };
  s.host = process.env.TESTBED_HOST || s.host || detectLanIp();
  if (!s.host) {
    throw new Error(
      "could not detect a LAN address: set TESTBED_HOST to an address containers can reach (not localhost)",
    );
  }
  if (!/^[A-Za-z0-9.-]+$/.test(s.host)) {
    throw new Error(
      `TESTBED_HOST must be a host name or IPv4 address, got ${JSON.stringify(s.host)}`,
    );
  }
  if (["localhost", "127.0.0.1", "::1"].includes(s.host)) {
    throw new Error(
      "TESTBED_HOST must be reachable from inside the containers (presigned media URLs are signed for it): use the LAN IP",
    );
  }
  const taken = new Set();
  for (const [key, env, def] of PORTS) {
    if (process.env[env]) {
      s[key] = Number(process.env[env]);
    } else if (!s[key]) {
      let p = def;
      while (taken.has(p) || !(await portFree(p))) p++;
      s[key] = p;
    }
    taken.add(s[key]);
  }
  s.bind = process.env.TESTBED_BIND || s.bind || "0.0.0.0";
  s.secrets = { ...(s.secrets ?? {}) };
  for (const k of SECRET_KEYS) s.secrets[k] ??= randomBytes(24).toString("base64url");
  return s;
}

export function urls(s) {
  return {
    publicUrl: `https://${s.host}:${s.tlsPort}`,
    plainUrl: `http://127.0.0.1:${s.port}`,
    s3Url: `https://${s.host}:${s.s3TlsPort}`,
    minioUrl: `http://127.0.0.1:${s.minioPort}`,
    consoleUrl: `http://127.0.0.1:${s.consolePort}`,
    fakesUrl: `http://127.0.0.1:${s.fakesPort}`,
  };
}

/** Write the env file compose interpolates. `lidarrLibraryId` switches Lidarr on. */
export function writeEnvFile(s) {
  const lines = {
    TESTBED_PROJECT: PROJECT,
    TESTBED_HOST: s.host,
    TESTBED_BIND: s.bind,
    TESTBED_PORT: s.port,
    TESTBED_TLS_PORT: s.tlsPort,
    TESTBED_S3_TLS_PORT: s.s3TlsPort,
    TESTBED_MINIO_PORT: s.minioPort,
    TESTBED_CONSOLE_PORT: s.consolePort,
    TESTBED_FAKES_PORT: s.fakesPort,
    TESTBED_GOOGLE_AUTO_CONSENT: process.env.TESTBED_GOOGLE_AUTO_CONSENT ?? "1",
    TESTBED_SECRET_KEY: s.secrets.secretKey,
    TESTBED_METRICS_TOKEN: s.secrets.metricsToken,
    TESTBED_FAKES_LIDARR_API_KEY: s.secrets.lidarrApiKey,
    TESTBED_FAKES_LIDARR_WEBHOOK_PASSWORD: s.secrets.lidarrWebhookPassword,
    TESTBED_GOOGLE_CLIENT_SECRET: s.secrets.googleClientSecret,
  };
  if (s.lidarrLibraryId) {
    Object.assign(lines, {
      TESTBED_LIDARR_URL: "http://fakes:9100/lidarr",
      TESTBED_LIDARR_API_KEY: s.secrets.lidarrApiKey,
      TESTBED_LIDARR_LIBRARY_ID: s.lidarrLibraryId,
      TESTBED_LIDARR_ROOT_FOLDER: "/music",
      TESTBED_LIDARR_WEBHOOK_PASSWORD: s.secrets.lidarrWebhookPassword,
    });
  }
  ensureStateDir();
  writeFileSync(
    ENV_FILE,
    `${Object.entries(lines)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n")}\n`,
    { mode: 0o600 },
  );
}

/** Environment for docker/compose calls: rootless Podman's socket unless DOCKER_HOST is set. */
export function dockerEnv() {
  const env = { ...process.env };
  if (!env.DOCKER_HOST && env.XDG_RUNTIME_DIR) {
    const sock = join(env.XDG_RUNTIME_DIR, "podman", "podman.sock");
    if (existsSync(sock)) env.DOCKER_HOST = `unix://${sock}`;
  }
  // A DOCKER_CONTEXT would override DOCKER_HOST; the socket above is the same engine.
  if (env.DOCKER_HOST) delete env.DOCKER_CONTEXT;
  return env;
}

export function composeArgs() {
  return ["compose", "-p", PROJECT, "-f", join(TESTBED_DIR, "compose.yml"), "--env-file", ENV_FILE];
}

export function docker(args, opts = {}) {
  return spawnSync("docker", args, {
    stdio: opts.capture ? ["pipe", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    env: dockerEnv(),
    input: opts.input,
    cwd: TESTBED_DIR,
    maxBuffer: 64 * 1024 * 1024,
  });
}

export function compose(args, opts = {}) {
  return docker([...composeArgs(), ...args], opts);
}

export const containerName = (service) => `${PROJECT}-${service}-1`;

/** Run the server CLI inside the SoundBucket container. */
export function serverCli(args, input) {
  const r = docker(
    [
      "exec",
      ...(input !== undefined ? ["-i"] : []),
      containerName("soundbucket"),
      "node",
      "dist/index.js",
      ...args,
    ],
    { capture: true, input },
  );
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until it returns a truthy value or the time runs out. */
export async function waitFor(what, fn, { timeoutMs = 120_000, intervalMs = 1000 } = {}) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
}

// ---------------------------------------------------------------------------------------------- TOTP

export function base32Decode(base32) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of base32.replace(/[\s=]/g, "").toUpperCase()) {
    bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  }
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => Number.parseInt(b, 2)));
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s), like any authenticator app. */
export function totp(base32, nowMs = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000 / 30)));
  const h = createHmac("sha1", base32Decode(base32)).update(counter).digest();
  const off = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(off) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** Wait until the next 30 s TOTP window (a code is accepted once per window). */
export async function nextTotpWindow() {
  const ms = 30_000 - (Date.now() % 30_000) + 250;
  await sleep(ms);
}

// ---------------------------------------------------------------------------------------- HTTP client

/**
 * Minimal API client. `token` (device bearer) or a cookie jar (web session; writes send Origin =
 * the public origin, which passes the CSRF rule). `json()` throws on unexpected statuses.
 */
export class Api {
  constructor(base, { token = null, origin = null } = {}) {
    this.base = base.replace(/\/$/, "");
    this.token = token;
    this.origin = origin ?? new URL(this.base).origin;
    this.cookies = new Map();
  }

  withToken(token) {
    return new Api(this.base, { token, origin: this.origin });
  }

  async raw(method, path, { body, headers = {}, redirect = "manual", rawBody } = {}) {
    const h = { ...headers };
    if (this.token) h.authorization = `Bearer ${this.token}`;
    if (this.cookies.size) h.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    if (!this.token && !["GET", "HEAD"].includes(method) && h.origin === undefined) {
      h.origin = this.origin;
    }
    let payload = rawBody;
    if (body !== undefined) {
      h["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const url = /^https?:/.test(path) ? path : `${this.base}${path}`;
    const res = await fetch(url, { method, headers: h, body: payload, redirect });
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (v === "" || /max-age=0|expires=thu, 01 jan 1970/i.test(c)) this.cookies.delete(k);
      else this.cookies.set(k, v);
    }
    return res;
  }

  /** Request and parse JSON; `expect` is the status (or list of statuses) that is not an error. */
  async json(method, path, opts = {}) {
    const res = await this.raw(method, path, opts);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    const expect = opts.expect ?? [200, 201, 202, 204];
    const ok = Array.isArray(expect) ? expect.includes(res.status) : expect === res.status;
    if (!ok) {
      const err = new Error(
        `${method} ${path} -> ${res.status} ${typeof data === "string" ? data.slice(0, 300) : JSON.stringify(data)}`,
      );
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return { status: res.status, data, headers: res.headers };
  }

  get(path, opts) {
    return this.json("GET", path, opts).then((r) => r.data);
  }
  post(path, body, opts = {}) {
    return this.json("POST", path, { ...opts, body }).then((r) => r.data);
  }
  put(path, body, opts = {}) {
    return this.json("PUT", path, { ...opts, body }).then((r) => r.data);
  }
  patch(path, body, opts = {}) {
    return this.json("PATCH", path, { ...opts, body }).then((r) => r.data);
  }
  del(path, opts = {}) {
    return this.json("DELETE", path, opts).then((r) => r.data);
  }
}

const TOTP_STEPS_FILE = join(STATE_DIR, "totp-steps.json");
const stepOf = (ms) => Math.floor(ms / 30_000);
const secretId = (secret) =>
  createHmac("sha256", "testbed").update(secret).digest("hex").slice(0, 16);

/**
 * Submit a TOTP code through `send(code)` (which returns `{ok, code}`). The server accepts each 30 s
 * step once (and the next step early), and wrong codes count against a per-account limit, so the last
 * step used per secret is remembered in .state and never sent twice: use the current step, else the
 * next one, else wait for a fresh window.
 */
export async function withTotp(secret, send) {
  const used = readJson(TOTP_STEPS_FILE, {});
  const id = secretId(secret);
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    const now = stepOf(Date.now());
    const step = Math.max(now, (used[id] ?? -1) + 1);
    if (step > now + 1) {
      await nextTotpWindow();
      continue;
    }
    last = await send(totp(secret, step * 30_000 + 1000));
    used[id] = step;
    writeJson(TOTP_STEPS_FILE, used);
    if (last.ok || last.code !== "invalid_code") return last;
  }
  return last;
}

/**
 * Sign in (device bearer by default, `client: "web"` for a cookie session). Handles two-factor with the
 * stored secret.
 */
export async function login(
  base,
  { username, password, totpSecret },
  { client = "device", origin } = {},
) {
  const api = new Api(base, { origin });
  const body = { username, password, client, deviceName: "testbed" };
  const first = await api.json("POST", "/api/auth/login", { body });
  let session = first.data;
  if (session.mfaRequired) {
    if (!totpSecret) throw new Error(`${username} needs a TOTP secret`);
    const r = await withTotp(totpSecret, async (code) => {
      const x = await api.json("POST", "/api/auth/login/mfa", {
        body: { challenge: session.challenge, code },
        expect: [200, 401],
      });
      return { ok: x.status === 200, code: x.data?.error?.code, data: x.data };
    });
    if (!r.ok) throw new Error(`MFA login failed for ${username}: ${JSON.stringify(r.data)}`);
    session = r.data;
  }
  if (client === "device") api.token = session.token;
  api.session = session;
  return api;
}
