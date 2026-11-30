// Shared context for the API contract suite (node:test). Parameterised by environment so the same
// suite can run against the test bed or, read-only, against a live server:
//   BASE_URL                 the server (the bed's SB_PUBLIC_URL by default)
//   TESTBED_CREDENTIALS      JSON written by the seeder ({users: {admin, member, member2, ops}, ids, fixtures})
//     or SB_ADMIN_USER/SB_ADMIN_PASSWORD, SB_MEMBER_USER/SB_MEMBER_PASSWORD (+ SB_ADMIN_TOTP_SECRET) for live
//   TESTBED_LIVE=1           skip every test that writes server state (marked `destructive`)
//   TESTBED_FAKES_URL        the fakes service (control API); tests that need it skip without it
//   TESTBED_CONTAINER        SoundBucket container, for CLI checks (backups) via `docker exec`
//   TESTBED_METRICS_TOKEN    bearer for /metrics
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dockerEnv, login, readJson } from "../../lib.mjs";

export const BASE = (process.env.BASE_URL ?? "").replace(/\/$/, "");
if (!BASE) throw new Error("BASE_URL is required (run through `node testbed/run.mjs test`)");
export const LIVE = process.env.TESTBED_LIVE === "1";
export const FAKES = process.env.TESTBED_FAKES_URL ?? "";
export const CONTAINER = process.env.TESTBED_CONTAINER ?? "";
export const METRICS_TOKEN = process.env.TESTBED_METRICS_TOKEN ?? "";

const fileCreds = process.env.TESTBED_CREDENTIALS
  ? readJson(process.env.TESTBED_CREDENTIALS)
  : null;
export const CREDS = fileCreds ?? {
  users: {
    admin: {
      username: process.env.SB_ADMIN_USER,
      password: process.env.SB_ADMIN_PASSWORD,
      totpSecret: process.env.SB_ADMIN_TOTP_SECRET,
    },
    member: { username: process.env.SB_MEMBER_USER, password: process.env.SB_MEMBER_PASSWORD },
  },
  ids: {},
  fixtures: { albums: [], books: [] },
};
export const IDS = CREDS.ids ?? {};
export const FIXTURES = CREDS.fixtures ?? { albums: [], books: [] };
export const CATALOG = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../../fakes/catalog.json", import.meta.url), "utf8"));
  } catch {
    return { artists: [], albums: [], audiobooks: [], podcasts: [] };
  }
})();

/** Options for a test that changes server state: skipped with --live. */
export const destructive = (extra = {}) => ({
  ...extra,
  skip: LIVE ? "live mode: writes server state" : extra.skip,
});

const sessions = new Map();
/** A device (bearer) session for a seeded role, cached per test file. */
export async function as(role) {
  if (!sessions.has(role)) {
    const c = CREDS.users[role];
    if (!c?.username) throw new Error(`no credentials for role ${role}`);
    sessions.set(role, await login(BASE, c));
  }
  return sessions.get(role);
}

/** A fresh cookie (web) session; writes send Origin = BASE's origin. */
export async function web(role) {
  return login(BASE, CREDS.users[role], { client: "web" });
}

let fakesState;
/** Skip reason when the real fakes are not running (the placeholder answers 404 here). */
export async function fakesSkip() {
  if (fakesState === undefined) {
    fakesState = null;
    if (FAKES) {
      try {
        const r = await fetch(`${FAKES}/__control/state`);
        if (r.ok) fakesState = await r.json();
      } catch {}
    }
  }
  return fakesState ? false : "needs the fakes service (GET /__control/state unavailable)";
}

export async function control(method, path, body) {
  const r = await fetch(`${FAKES}/__control${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: r.status, data };
}

/** Run the server CLI in the bed's container. */
export function cli(...args) {
  const r = spawnSync("docker", ["exec", CONTAINER, "node", "dist/index.js", ...args], {
    encoding: "utf8",
    env: dockerEnv(),
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

export const cliSkip = () =>
  CONTAINER && !LIVE ? false : "needs the bed's container (docker exec)";

export async function poll(what, fn, { timeoutMs = 60_000, intervalMs = 1000 } = {}) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out: ${what}${last ? ` (${last.message})` : ""}`);
}

export const now = () => Date.now();
export const uuid = () => crypto.randomUUID();
