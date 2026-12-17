import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { MinioContainer, type StartedMinioContainer } from "@testcontainers/minio";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningApp, startApp } from "../../src/app.js";
import { timeStep, totpAt } from "../../src/auth/totp.js";

const KEY = "insecure-test-key-do-not-use-in-prod-0123456789";
const OTHER_KEY = "a-completely-different-key-0123456789abcdef";
const PW = "correct horse battery";

let container: StartedMinioContainer | undefined;
let skipReason: string | undefined;
const dirs: string[] = [];

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

beforeAll(async () => {
  try {
    container = await new MinioContainer(
      process.env.SB_TEST_MINIO_IMAGE ?? "docker.io/chainguard/minio:latest",
    ).start();
  } catch (err) {
    skipReason = `no container runtime reachable (${err instanceof Error ? err.message : err})`;
    console.warn(`SKIPPING auth integration tests: ${skipReason}`);
    return;
  }
  const admin = new S3Client({
    endpoint: container.getConnectionUrl(),
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: container.getUsername(), secretAccessKey: container.getPassword() },
  });
  for (const Bucket of ["media", "backups"]) await admin.send(new CreateBucketCommand({ Bucket }));
});

afterAll(async () => {
  await container?.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const clock = { t: Date.now() };

async function boot(dir: string, extra: Record<string, string> = {}) {
  const lines: Record<string, unknown>[] = [];
  const logger = pino({ level: "info" }, { write: (l: string) => void lines.push(JSON.parse(l)) });
  const port = await freePort();
  const app: RunningApp = await startApp({
    logger,
    authClock: () => clock.t,
    probe: async () => ({ ok: true, detail: "ffprobe (fake)" }),
    catchUpDelayMs: 3_600_000,
    env: {
      SB_DATA_DIR: dir,
      SB_HOST: "127.0.0.1",
      SB_PORT: String(port),
      SB_PUBLIC_URL: `http://127.0.0.1:${port}`,
      SB_S3_ENDPOINT: container?.getConnectionUrl() ?? "",
      SB_S3_BUCKET: "media",
      SB_S3_ACCESS_KEY_ID: container?.getUsername() ?? "",
      SB_S3_SECRET_ACCESS_KEY: container?.getPassword() ?? "",
      SB_S3_FORCE_PATH_STYLE: "true",
      SB_BACKUP_S3_BUCKET: "backups",
      SB_BACKUP_S3_PREFIX: "_system/auth-flow/",
      SB_SECRET_KEY: KEY,
      SB_REQUIRE_TOTP: "all",
      ...extra,
    },
  });
  return { app, lines };
}

/** Real HTTP against the listening server. */
async function http(
  app: RunningApp,
  method: string,
  path: string,
  o: { body?: unknown; cookie?: string } = {},
) {
  const res = await fetch(`${app.address}${path}`, {
    method,
    headers: {
      ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(o.cookie ? { cookie: o.cookie, origin: app.address } : {}),
    },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    redirect: "manual",
  });
  const text = await res.text();
  const setCookie = res.headers.get("set-cookie");
  return {
    status: res.status,
    // biome-ignore lint/suspicious/noExplicitAny: test helper; responses are inspected loosely
    json: text ? (JSON.parse(text) as any) : undefined,
    cookie: setCookie?.split(";")[0],
    setCookie,
  };
}

const code = (secret: string) => totpAt(secret, timeStep(clock.t) * 30_000);
/** Move past the TOTP step used last (a code can be used once). */
const nextStep = () => {
  clock.t += 90_000;
};

async function enrol(app: RunningApp, cookie: string, password: string = PW) {
  const begin = await http(app, "POST", "/api/me/totp/begin", { body: { password }, cookie });
  const secret = begin.json.secret as string;
  const confirm = await http(app, "POST", "/api/me/totp/confirm", {
    body: { code: code(secret) },
    cookie,
  });
  expect(confirm.status).toBe(200);
  return { secret, recoveryCodes: confirm.json.recoveryCodes as string[] };
}

async function loginWithTotp(app: RunningApp, username: string, secret: string) {
  nextStep();
  const first = await http(app, "POST", "/api/auth/login", { body: { username, password: PW } });
  expect(first.json.mfaRequired).toBe(true);
  return http(app, "POST", "/api/auth/login/mfa", {
    body: { challenge: first.json.challenge, code: code(secret) },
  });
}

describe("auth end to end (full app against MinIO)", () => {
  it("setup, enrol, invite, accept, login, backup, then restore with the same and a different SB_SECRET_KEY", async (ctx) => {
    if (skipReason) return ctx.skip();
    const dir1 = mkdtempSync(join(tmpdir(), "sb-auth1-"));
    const dir2 = mkdtempSync(join(tmpdir(), "sb-auth2-"));
    const dir3 = mkdtempSync(join(tmpdir(), "sb-auth3-"));
    dirs.push(dir1, dir2, dir3);

    // --- boot, setup with the logged token ---------------------------------------------------
    const first = await boot(dir1);
    const app = first.app;
    const warn = first.lines.find((l) => String(l.msg).startsWith("FIRST-RUN SETUP"));
    expect(warn).toBeDefined();
    const token = /: (\S+) \. /.exec(String(warn?.msg))?.[1] as string;

    expect(
      (
        await http(app, "POST", "/api/setup", {
          body: { token: "wrong", username: "owner", password: PW },
        })
      ).status,
    ).toBe(403);
    const setup = await http(app, "POST", "/api/setup", {
      body: { token, username: "owner", password: PW },
    });
    expect(setup.status).toBe(201);
    expect(setup.json.mfaSetupRequired).toBe(true);
    const adminCookie = setup.cookie as string;
    expect(
      (await http(app, "POST", "/api/setup", { body: { token, username: "again", password: PW } }))
        .status,
    ).toBe(409);

    // restricted until TOTP is on
    expect((await http(app, "GET", "/api/libraries", { cookie: adminCookie })).status).toBe(403);
    // even the restricted session must prove the password before a secret is issued
    for (const body of [{}, { password: "not the password" }]) {
      const refused = await http(app, "POST", "/api/me/totp/begin", { body, cookie: adminCookie });
      expect([400, 403]).toContain(refused.status);
      expect(refused.json.secret).toBeUndefined();
    }
    const adminTotp = await enrol(app, adminCookie);
    expect((await http(app, "GET", "/api/libraries", { cookie: adminCookie })).status).toBe(200);

    // --- library on the (read-only checked) bucket, invite, accept ---------------------------
    const lib = await http(app, "POST", "/api/admin/libraries", {
      cookie: adminCookie,
      body: { name: "Books", kind: "book", prefix: "books/" },
    });
    expect(lib.status).toBe(201);
    expect(lib.json.warnings[0]).toContain("no objects found"); // empty bucket: warned, allowed
    // first-run setup creates libraries through this same route, Sermons included
    const sermons = await http(app, "POST", "/api/admin/libraries", {
      cookie: adminCookie,
      body: { name: "Sermons", kind: "sermon", prefix: "sermons/" },
    });
    expect(sermons.status).toBe(201);
    expect(sermons.json.library).toMatchObject({ name: "Sermons", kind: "sermon" });
    const invite = await http(app, "POST", "/api/admin/invites", {
      cookie: adminCookie,
      body: { grants: [{ libraryId: lib.json.library.id, role: "listener" }] },
    });
    expect(invite.json.url).toMatch(new RegExp(`^${app.address}/invite/`));
    const code1 = (invite.json.url as string).split("/invite/")[1];
    const accepted = await http(app, "POST", `/api/invites/${code1}/accept`, {
      body: { username: "dave", password: PW },
    });
    expect(accepted.status).toBe(201);
    const daveTotp = await enrol(app, accepted.cookie as string);

    // --- login with password + TOTP ----------------------------------------------------------
    const daveLogin = await loginWithTotp(app, "dave", daveTotp.secret);
    expect(daveLogin.status).toBe(200);
    const me = await http(app, "GET", "/api/me", { cookie: daveLogin.cookie });
    expect(me.json).toMatchObject({ username: "dave", totpEnabled: true });
    expect(me.json.libraries).toHaveLength(1);

    // --- backup, stop -----------------------------------------------------------------------
    const made = await app.backup.create("integration");
    expect((await app.backup.list()).map((e) => e.name)).toContain(made.name);
    await app.stop();

    // --- same key on a fresh host: 2FA keeps working ----------------------------------------
    const second = await boot(dir2, { SB_AUTO_RESTORE: "true" });
    try {
      expect(second.lines.some((l) => String(l.msg).startsWith("FIRST-RUN SETUP"))).toBe(false);
      const dave = await loginWithTotp(second.app, "dave", daveTotp.secret);
      expect(dave.status).toBe(200);
      expect(dave.json.user.username).toBe("dave");
      const owner = await loginWithTotp(second.app, "owner", adminTotp.secret);
      expect(owner.status).toBe(200);
      // a recovery code issued before the backup still works too
      const rc = await http(second.app, "POST", "/api/auth/login", {
        body: { username: "dave", password: PW },
      });
      const viaRecovery = await http(second.app, "POST", "/api/auth/login/mfa", {
        body: { challenge: rc.json.challenge, recoveryCode: daveTotp.recoveryCodes[0] },
      });
      expect(viaRecovery.status).toBe(200);
    } finally {
      await second.app.stop();
    }

    // --- different key: startup succeeds, TOTP fails cleanly with a clear log error ------------
    const third = await boot(dir3, { SB_AUTO_RESTORE: "true", SB_SECRET_KEY: OTHER_KEY });
    try {
      expect((await fetch(`${third.app.address}/readyz`)).status).toBe(200);
      nextStep();
      const pw = await http(third.app, "POST", "/api/auth/login", {
        body: { username: "dave", password: PW },
      });
      expect(pw.status).toBe(200);
      expect(pw.json.mfaRequired).toBe(true);
      const fail = await http(third.app, "POST", "/api/auth/login/mfa", {
        body: { challenge: pw.json.challenge, code: code(daveTotp.secret) },
      });
      expect(fail.status).toBe(401);
      expect(fail.json.error.code).toBe("invalid_code");
      expect(fail.setCookie).toBeNull();
      const logged = third.lines.find((l) =>
        String(l.msg).includes("TOTP secret cannot be decrypted"),
      );
      expect(logged?.msg).toBe(
        "TOTP secret cannot be decrypted — SB_SECRET_KEY differs from the one used when it was enrolled",
      );
      expect(logged?.level).toBe(50);
      // recovery codes are keyed by the secret too: they fail, equally cleanly
      const pw2 = await http(third.app, "POST", "/api/auth/login", {
        body: { username: "dave", password: PW },
      });
      const rec = await http(third.app, "POST", "/api/auth/login/mfa", {
        body: { challenge: pw2.json.challenge, recoveryCode: daveTotp.recoveryCodes[1] },
      });
      expect(rec.status).toBe(401);
      // the way out: an admin resets TOTP, the user enrols again
      third.app.auth.mfa.adminReset(
        (third.app.auth.users.findByUsername("dave") as { id: string }).id,
      );
      const again = await http(third.app, "POST", "/api/auth/login", {
        body: { username: "dave", password: PW },
      });
      expect(again.status).toBe(200);
      expect(again.json.mfaSetupRequired).toBe(true);
    } finally {
      await third.app.stop();
    }
  });
});
