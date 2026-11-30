#!/usr/bin/env node
// SoundBucket local test bed driver.
//   node testbed/run.mjs up        build, start, wait healthy, seed, print a summary
//   node testbed/run.mjs down      remove containers, networks and volumes (keeps the fixture cache)
//   node testbed/run.mjs reset     down + up
//   node testbed/run.mjs status    containers and health
//   node testbed/run.mjs logs [service]
//   node testbed/run.mjs test [--keep] [--live] [--restart] [--skip-e2e]   up if needed, run every suite
//   node testbed/run.mjs totp [user]   print the current two-factor code of a seeded user
//   node testbed/run.mjs summary   print URLs and credentials again
// Rootless Podman is used through its Docker-compatible socket; see testbed/README.md.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import {
  CA_FILE,
  CREDENTIALS_FILE,
  compose,
  containerName,
  docker,
  ENV_FILE,
  PROJECT,
  ROOT,
  readJson,
  resolveSettings,
  SETTINGS_FILE,
  STATE_DIR,
  TESTBED_DIR,
  testbedSecrets,
  totp,
  urls,
  waitFor,
  writeEnvFile,
  writeJson,
} from "./lib.mjs";
import { seed } from "./seed.mjs";

const [cmd = "help", ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith("--")));
const args = rest.filter((a) => !a.startsWith("--"));

function must(r, what) {
  if (r.status !== 0) {
    throw new Error(
      `${what} failed (exit ${r.status})${r.stderr ? `: ${r.stderr.slice(-2000)}` : ""}`,
    );
  }
  return r;
}

function preflight() {
  for (const [bin, hint] of [
    ["docker", "the docker CLI with the compose plugin (talking to rootless Podman)"],
    ["ffmpeg", "ffmpeg (fixtures are generated locally)"],
  ]) {
    const r = spawnSync(bin, [bin === "ffmpeg" ? "-version" : "--version"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`missing ${hint}`);
  }
  const r = docker(["info", "--format", "{{.ServerVersion}}"], { capture: true });
  if (r.status !== 0) {
    throw new Error(
      "cannot reach the container engine: start the Podman socket (systemctl --user start podman.socket) or set DOCKER_HOST",
    );
  }
}

function running() {
  const r = docker(["inspect", "-f", "{{.State.Running}}", containerName("soundbucket")], {
    capture: true,
  });
  return r.status === 0 && r.stdout.trim() === "true";
}

async function waitHealthy(base) {
  await waitFor(
    "SoundBucket /readyz",
    async () => {
      const r = await fetch(`${base}/readyz`);
      return r.status === 200;
    },
    { timeoutMs: 180_000, intervalMs: 1500 },
  );
}

function exportCa() {
  const r = must(
    docker(["exec", containerName("caddy"), "cat", "/ca/root.crt"], {
      capture: true,
    }),
    "reading the Caddy root CA",
  );
  writeFileSync(CA_FILE, r.stdout);
}

async function up() {
  const t0 = Date.now();
  preflight();
  const s = await resolveSettings();
  writeJson(SETTINGS_FILE, s);
  writeEnvFile(s);
  const u = urls(s);
  console.log(`testbed: host ${s.host}, SoundBucket ${u.publicUrl} (plain ${u.plainUrl})`);
  if (!flags.has("--no-build")) {
    console.log("testbed: building images (soundbucket:testbed, soundbucket-fakes:testbed)…");
    must(compose(["build"]), "image build");
  }
  must(compose(["up", "-d", "--remove-orphans"]), "compose up");
  await waitHealthy(u.plainUrl);
  exportCa();
  // Every fetch to the TLS front from here on (seeding, tests) trusts the bed's CA.
  process.env.NODE_EXTRA_CA_CERTS = CA_FILE;

  const result = await seed({
    settings: s,
    onLidarrLibrary: async (libraryId) => {
      if (s.lidarrLibraryId === libraryId) return false;
      s.lidarrLibraryId = libraryId;
      writeJson(SETTINGS_FILE, s);
      writeEnvFile(s);
      console.log("testbed: enabling Lidarr (recreating the SoundBucket container)…");
      must(compose(["up", "-d", "soundbucket"]), "compose up soundbucket");
      await waitHealthy(u.plainUrl);
      return true;
    },
  });
  summary(result);
  console.log(`testbed: up in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

function down() {
  if (existsSync(ENV_FILE)) {
    compose(["down", "-v", "--remove-orphans", "-t", "5"]);
  } else {
    // No env file: tear down by project name.
    docker(["compose", "-p", PROJECT, "down", "-v", "--remove-orphans"]);
  }
  // Keep the fixture cache; everything else belongs to this bed.
  if (existsSync(STATE_DIR)) {
    for (const f of readdirSync(STATE_DIR)) {
      if (f !== "fixtures") rmSync(join(STATE_DIR, f), { recursive: true, force: true });
    }
  }
  console.log("testbed: down (containers, networks and volumes removed)");
}

function summary(seeded) {
  const s = readJson(SETTINGS_FILE);
  const creds = readJson(CREDENTIALS_FILE);
  if (!s || !creds) {
    console.log("testbed: not up (no .state). Run: npm run testbed:up");
    return;
  }
  const u = urls(s);
  const lines = [
    "",
    "──────────────── SoundBucket test bed ────────────────",
    `Web app (TLS, SB_PUBLIC_URL): ${u.publicUrl}`,
    `Plain HTTP (bearer/API only): http://${s.host}:${s.port}   (cookie sign-in needs the TLS origin)`,
    `Media endpoint (presigned):   ${u.s3Url}`,
    `MinIO console:                ${u.consoleUrl}  (minioadmin / minioadmin)`,
    `Fakes + control:              ${u.fakesUrl}/__control/state`,
    `Metrics:                      curl --cacert ${CA_FILE} -H 'Authorization: Bearer ${testbedSecrets().metricsToken}' ${u.publicUrl}/metrics`,
    `Root CA:                      ${CA_FILE}`,
    "",
    "Users (username, password):",
  ];
  for (const [role, c] of Object.entries(creds.users)) {
    lines.push(
      `  ${role.padEnd(8)} ${c.username.padEnd(8)} ${c.password}${c.totpSecret ? `   TOTP secret ${c.totpSecret} (node testbed/run.mjs totp ${c.username})` : ""}`,
    );
  }
  if (seeded?.notes?.length) lines.push("", ...seeded.notes.map((n) => `note: ${n}`));
  lines.push(
    "",
    "Trust the CA: browsers import ca.crt as an authority; Android: Settings > Security > Encryption &",
    "credentials > Install a certificate > CA certificate (a debug build must also trust user CAs, see README).",
    `Emulator: adb push ${CA_FILE} /sdcard/Download/ then install as above; use ${u.publicUrl} as the server`,
    "(the emulator reaches the host's LAN address directly; 10.0.2.2 does not match the certificate's host).",
    "Phone on the LAN: same, the server address is the URL above.",
    "──────────────────────────────────────────────────────",
  );
  console.log(lines.join("\n"));
}

function status() {
  compose(["ps", "-a"]);
  const s = readJson(SETTINGS_FILE);
  if (s) {
    const shown = {
      ...s,
      secrets: Object.fromEntries(Object.keys(s.secrets ?? {}).map((k) => [k, "…"])),
    };
    console.log(`\nsettings: ${JSON.stringify(shown)}`);
  }
}

async function test() {
  const t0 = Date.now();
  let s;
  if (!running() || !readJson(CREDENTIALS_FILE)) {
    await up();
    s = readJson(SETTINGS_FILE);
  } else {
    s = readJson(SETTINGS_FILE);
    if (flags.has("--restart")) {
      // Opt-in: restart SoundBucket so its in-memory rate limits (login, TOTP, Drive connect, podcast
      // refresh, ...) start fresh, as on a new bed. Never the default: other agents may share this bed.
      console.log("testbed: reusing the running bed (restarting SoundBucket: --restart)");
      must(compose(["restart", "soundbucket"]), "restart soundbucket");
      await waitHealthy(urls(s).plainUrl);
    } else {
      console.log(
        "testbed: reusing the running bed (no restart; pass --restart to clear rate limits)",
      );
    }
  }
  process.env.NODE_EXTRA_CA_CERTS = CA_FILE;
  const u = urls(s);
  const env = {
    ...process.env,
    NODE_EXTRA_CA_CERTS: CA_FILE,
    BASE_URL: u.publicUrl,
    TESTBED_CREDENTIALS: CREDENTIALS_FILE,
    TESTBED_FAKES_URL: u.fakesUrl,
    TESTBED_CONTAINER: containerName("soundbucket"),
    TESTBED_METRICS_TOKEN: testbedSecrets().metricsToken,
    TESTBED_LIDARR_WEBHOOK_PASSWORD: testbedSecrets().lidarrWebhookPassword,
    TESTBED_GOOGLE_CLIENT_SECRET: testbedSecrets().googleClientSecret,
    ...(flags.has("--live") ? { TESTBED_LIVE: "1" } : {}),
  };
  const results = [];
  const run = (name, bin, argv, opts = {}) => {
    const t = Date.now();
    console.log(`\n=== ${name} ===`);
    const r = spawnSync(bin, argv, { stdio: "inherit", env, ...opts });
    results.push({ name, ok: r.status === 0, s: ((Date.now() - t) / 1000).toFixed(1) });
  };
  run("API contract suite", process.execPath, [
    "--test",
    "--test-concurrency=1",
    "--test-reporter=spec",
    ...(rest.find((a) => a.startsWith("--only="))
      ? [
          join(
            TESTBED_DIR,
            "tests",
            "api",
            `${rest.find((a) => a.startsWith("--only=")).slice(7)}*.test.mjs`,
          ),
        ]
      : [join(TESTBED_DIR, "tests", "api", "*.test.mjs")]),
  ]);
  if (!flags.has("--skip-e2e")) {
    // Chromium refuses service workers on certificate errors even with ignoreHTTPSErrors; trusting the
    // bed's current leaf keys by hash avoids that. A system Chromium is used when Playwright has none.
    const spki = [await leafSpki(s.host, s.tlsPort), await leafSpki(s.host, s.s3TlsPort)].join(",");
    const chromium = process.env.PW_CHROMIUM || findChromium();
    run("Playwright smoke (testbed)", "npx", ["playwright", "test", "e2e/testbed.spec.ts"], {
      cwd: join(ROOT, "apps", "web"),
      env: {
        ...env,
        SB_E2E_URL: u.publicUrl,
        SB_E2E_TESTBED: "1",
        SB_E2E_SPKI: spki,
        ...(chromium ? { PW_CHROMIUM: chromium } : {}),
      },
    });
  }
  console.log("\n=== results ===");
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}  (${r.s} s)`);
  console.log(`total ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const failed = results.some((r) => !r.ok);
  if (!flags.has("--keep")) down();
  else console.log("testbed: left running (--keep)");
  process.exit(failed ? 1 : 0);
}

/** base64 SHA-256 of the SubjectPublicKeyInfo of the certificate served on host:port. */
function leafSpki(host, port) {
  return new Promise((resolve, reject) => {
    const sock = tlsConnect({ host, port, rejectUnauthorized: false }, () => {
      const cert = sock.getPeerX509Certificate();
      sock.end();
      resolve(
        createHash("sha256")
          .update(cert.publicKey.export({ type: "spki", format: "der" }))
          .digest("base64"),
      );
    });
    sock.on("error", reject);
  });
}

/** Playwright's own browser if installed for this version, else a system Chromium. */
function findChromium() {
  const probe = spawnSync("npx", ["playwright", "install", "--dry-run", "chromium"], {
    cwd: join(ROOT, "apps", "web"),
    encoding: "utf8",
  });
  const m = /Install location:\s+(\S+)/.exec(probe.stdout ?? "");
  if (m && existsSync(m[1])) return null;
  for (const bin of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
    const w = spawnSync("which", [bin], { encoding: "utf8" });
    if (w.status === 0) return w.stdout.trim();
  }
  return null;
}

function printTotp() {
  const creds = readJson(CREDENTIALS_FILE);
  const name = args[0];
  const users = Object.values(creds?.users ?? {}).filter((c) => c.totpSecret);
  const user = users.find((c) => !name || c.username === name);
  if (!user) throw new Error(`no seeded user${name ? ` ${name}` : ""} with two-factor`);
  const left = 30 - Math.floor((Date.now() / 1000) % 30);
  console.log(`${user.username}: ${totp(user.totpSecret)}  (valid ${left} s more)`);
}

try {
  switch (cmd) {
    case "up":
      await up();
      break;
    case "down":
      down();
      break;
    case "reset":
      down();
      await up();
      break;
    case "status":
      status();
      break;
    case "logs":
      compose(["logs", "--tail", "200", ...(flags.has("--follow") ? ["-f"] : []), ...args]);
      break;
    case "test":
      await test();
      break;
    case "totp":
      printTotp();
      break;
    case "summary":
      summary();
      break;
    default:
      console.log(
        "usage: node testbed/run.mjs up|down|reset|status|logs [svc]|test [--keep] [--live] [--restart] [--skip-e2e]|totp [user]|summary",
      );
      process.exit(cmd === "help" ? 0 : 2);
  }
} catch (e) {
  console.error(`testbed: ${e.message}`);
  process.exit(1);
}
