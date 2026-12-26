import { afterEach, describe, expect, it } from "vitest";
import type { AuthError } from "../../src/auth/errors.js";
import { createLibraries, overlapForm } from "../../src/auth/libraries.js";
import {
  createAuthRateLimiters,
  TOTP_ACCOUNT_LIMIT,
  TOTP_ACCOUNT_WINDOW_MS,
} from "../../src/auth/rate-limit.js";
import { createAuthServices } from "../../src/auth/services.js";
import { makeAuthEnv, TEST_SECRET_KEY } from "../helpers/auth-env.js";
import { type HttpEnv, makeHttpEnv } from "../helpers/http-env.js";

let e: HttpEnv | undefined;
afterEach(async () => {
  await e?.cleanup();
  e = undefined;
});

const MIN = 60_000;
const ipN = (i: number) => `192.0.2.${(i % 200) + 1}`;

describe("TOTP enrolment start requires the password", () => {
  it("refuses a missing or wrong password without issuing a secret, accepts the right one", async () => {
    e = makeHttpEnv({ auth: { requireTotp: "none" } });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    const env = e;
    const pending = () =>
      env.opened.sqlite.prepare("SELECT totp_pending_enc p FROM users").get() as {
        p: string | null;
      };

    const none = await e.api.post("/api/me/totp/begin", {}, { cookie });
    // Nothing sent: 403 step_up_required naming what is accepted (a passkey proof also is).
    expect(none.statusCode).toBe(403);
    expect(none.json().error).toMatchObject({ code: "step_up_required", factors: ["password"] });
    const wrong = await e.api.post(
      "/api/me/totp/begin",
      { password: "nope nope nope" },
      { cookie },
    );
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().error.code).toBe("invalid_credentials");
    expect(wrong.json().secret).toBeUndefined();
    expect(pending().p).toBeNull();
    expect(e.auditActions()).not.toContain("totp.begin");

    const ok = await e.api.post("/api/me/totp/begin", { password: a.password }, { cookie });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().secret).toBeTruthy();
    expect(pending().p).not.toBeNull();
    expect(e.auditActions()).toContain("totp.begin");
  });

  it("applies to a session restricted to forced enrolment too", async () => {
    e = makeHttpEnv(); // admins must enrol
    const admin = await e.addUser("root-admin", { admin: true });
    const { cookie, res } = await e.login(admin);
    expect(res.json().mfaSetupRequired).toBe(true);
    const wrong = await e.api.post(
      "/api/me/totp/begin",
      { password: "nope nope nope" },
      { cookie },
    );
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().error.code).toBe("invalid_credentials");
    const ok = await e.api.post("/api/me/totp/begin", { password: admin.password }, { cookie });
    expect(ok.statusCode).toBe(200);
  });

  it("wrong passwords are counted before argon2 and rate limited like the other endpoints", async () => {
    e = makeHttpEnv({ auth: { requireTotp: "none" } });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    for (let i = 0; i < 10; i++) {
      const r = await e.api.post("/api/me/totp/begin", { password: "wrong wrong" }, { cookie });
      expect(r.statusCode).toBe(403);
    }
    const locked = await e.api.post("/api/me/totp/begin", { password: a.password }, { cookie });
    expect(locked.statusCode).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
  });
});

describe("per-account TOTP limiter", () => {
  it("constants and limiter", () => {
    expect(TOTP_ACCOUNT_LIMIT).toBe(10);
    expect(TOTP_ACCOUNT_WINDOW_MS).toBe(15 * MIN);
    const clock = { t: 0 };
    const { totpAccount } = createAuthRateLimiters(() => clock.t);
    for (let i = 0; i < 10; i++) totpAccount.hit("u1");
    expect(totpAccount.check("u1").allowed).toBe(false);
    expect(totpAccount.check("u2").allowed).toBe(true);
    clock.t += 15 * MIN + 1;
    expect(totpAccount.check("u1").allowed).toBe(true);
  });

  async function enrolled(name = "alice") {
    e = makeHttpEnv({ auth: { requireTotp: "none" } });
    const a = await e.addUser(name);
    const s = await e.login(a);
    const totp = await e.enrolTotp({ cookie: s.cookie });
    return { a, cookie: s.cookie, ...totp };
  }
  async function challenge(a: { username: string; password: string }, ip: string) {
    const r = await e?.api.post("/api/auth/login", a, { ip });
    return r?.json().challenge as string;
  }

  it("locks login TOTP after 10 wrong codes, even for a correct code, but not recovery codes", async () => {
    const { a, secret, recoveryCodes } = await enrolled();
    if (!e) throw new Error("env");
    e.clock.t += 2 * MIN;
    for (let i = 0; i < 10; i++) {
      const c = await challenge(a, ipN(i));
      const r = await e.api.post(
        "/api/auth/login/mfa",
        { challenge: c, code: "000000" },
        { ip: ipN(i) },
      );
      expect(r.statusCode).toBe(401);
    }
    const c = await challenge(a, ipN(50));
    const refused = await e.api.post(
      "/api/auth/login/mfa",
      { challenge: c, code: e.totpNow(secret) },
      { ip: ipN(50) },
    );
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error.code).toBe("rate_limited");
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    const rows = e.opened.sqlite
      .prepare(
        "SELECT target_user_id t, details_json d FROM audit_events WHERE action = 'rate_limit'",
      )
      .all() as { t: string; d: string }[];
    expect(rows.some((r) => r.t === a.id && JSON.parse(r.d).scope === "totp_account")).toBe(true);

    // recovery code on the same challenge still works: it is only under the per-IP limit
    const viaRecovery = await e.api.post(
      "/api/auth/login/mfa",
      { challenge: c, recoveryCode: recoveryCodes[0] },
      { ip: ipN(50) },
    );
    expect(viaRecovery.statusCode).toBe(200);

    // window passes: TOTP works again
    e.clock.t += 16 * MIN;
    const c2 = await challenge(a, ipN(60));
    const again = await e.api.post(
      "/api/auth/login/mfa",
      { challenge: c2, code: e.totpNow(secret) },
      { ip: ipN(60) },
    );
    expect(again.statusCode).toBe(200);
  });

  it("is per account, and a successful code does not reset the counter", async () => {
    const { a, secret } = await enrolled();
    if (!e) throw new Error("env");
    const other = await e.addUser("bobby");
    e.clock.t += 2 * MIN;
    const wrong = async (n: number, from: number) => {
      for (let i = 0; i < n; i++) {
        const c = await challenge(a, ipN(from + i));
        await e?.api.post(
          "/api/auth/login/mfa",
          { challenge: c, code: "000000" },
          { ip: ipN(from + i) },
        );
      }
    };
    await wrong(6, 0);
    e.clock.t += 2 * MIN;
    const c = await challenge(a, ipN(20));
    const good = await e.api.post(
      "/api/auth/login/mfa",
      { challenge: c, code: e.totpNow(secret) },
      { ip: ipN(20) },
    );
    expect(good.statusCode).toBe(200);
    await wrong(4, 30); // 6 + 4 = 10 wrong in the window, the success in between did not reset
    e.clock.t += 2 * MIN;
    const c2 = await challenge(a, ipN(40));
    const refused = await e.api.post(
      "/api/auth/login/mfa",
      { challenge: c2, code: e.totpNow(secret) },
      { ip: ipN(40) },
    );
    expect(refused.statusCode).toBe(429);
    // another account is unaffected
    expect(e.svc.rateLimiters.totpAccount.check(other.id).allowed).toBe(true);
  });

  it("covers enrolment confirmation", async () => {
    e = makeHttpEnv({ auth: { requireTotp: "none" } });
    const a = await e.addUser("alice");
    const { cookie } = await e.login(a);
    const begin = await e.api.post("/api/me/totp/begin", { password: a.password }, { cookie });
    const secret = begin.json().secret as string;
    for (let i = 0; i < 10; i++) {
      const r = await e.api.post(
        "/api/me/totp/confirm",
        { code: "000000" },
        { cookie, ip: ipN(i) },
      );
      expect(r.statusCode).toBe(400);
    }
    const refused = await e.api.post(
      "/api/me/totp/confirm",
      { code: e.totpNow(secret) },
      { cookie, ip: ipN(99) },
    );
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    e.clock.t += 16 * MIN;
    const ok = await e.api.post("/api/me/totp/confirm", { code: e.totpNow(secret) }, { cookie });
    expect(ok.statusCode).toBe(200);
  });

  it("covers disabling TOTP", async () => {
    const { a, secret, cookie } = await enrolled();
    if (!e) throw new Error("env");
    e.clock.t += 2 * MIN;
    for (let i = 0; i < 10; i++) {
      const r = await e.api.post(
        "/api/me/totp/disable",
        { password: a.password, code: "000000" },
        { cookie, ip: ipN(i) },
      );
      expect(r.statusCode).toBe(403);
    }
    const refused = await e.api.post(
      "/api/me/totp/disable",
      { password: a.password, code: e.totpNow(secret) },
      { cookie, ip: ipN(99) },
    );
    expect(refused.statusCode).toBe(429);
    expect((await e.api.get("/api/me", { cookie })).json().totpEnabled).toBe(true);
  });
});

describe("library prefixes vs the backup prefix", () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      return (err as AuthError).code;
    }
    return undefined;
  };
  const withBackup = (backupPrefix?: string) => {
    const env = makeAuthEnv();
    return {
      env,
      libs: createLibraries({ db: env.opened.db, now: () => env.clock.t, backupPrefix }),
    };
  };

  it("overlapForm normalises slashes", () => {
    expect(overlapForm("/a/b//")).toBe("a/b/");
    expect(overlapForm("a")).toBe("a/");
    expect(overlapForm("")).toBe("");
  });

  it("refuses overlap in both directions when backups share the media bucket", () => {
    const { env, libs } = withBackup("backups/db/");
    try {
      for (const p of ["backups", "backups/db", "backups/db/sub", "backups/db/"]) {
        expect(
          code(() => libs.create({ name: p, kind: "book", prefix: p })),
          p,
        ).toBe("invalid_prefix");
      }
      const ok = libs.create({ name: "ok", kind: "book", prefix: "backups-not/x" });
      expect(code(() => libs.update(ok.id, { prefix: "backups/db/z" }))).toBe("invalid_prefix");
      expect(libs.update(ok.id, { prefix: "media/books" }).prefix).toBe("media/books/");
    } finally {
      env.cleanup();
    }
  });

  it("an empty (root) backup prefix overlaps every library", () => {
    const { env, libs } = withBackup("");
    try {
      expect(code(() => libs.create({ name: "a", kind: "book", prefix: "anything" }))).toBe(
        "invalid_prefix",
      );
    } finally {
      env.cleanup();
    }
  });

  it("no restriction beyond _system/ when backups are elsewhere", () => {
    const { env, libs } = withBackup(undefined);
    try {
      expect(libs.create({ name: "a", kind: "book", prefix: "backups/db" }).prefix).toBe(
        "backups/db/",
      );
      expect(code(() => libs.create({ name: "b", kind: "book", prefix: "_system/x" }))).toBe(
        "invalid_prefix",
      );
    } finally {
      env.cleanup();
    }
  });

  it("services wire it from config only for an s3 target in the media bucket", () => {
    const env = makeAuthEnv();
    try {
      const mk = (target: unknown) =>
        createAuthServices({
          db: env.opened.db,
          config: { secretKey: TEST_SECRET_KEY, auth: env.authConfig, backup: { target } as never },
        }).libraries;
      const same = mk({ kind: "s3", bucket: "m", prefix: "bk/", sameBucketAsMedia: true });
      expect(code(() => same.create({ name: "x", kind: "book", prefix: "bk/a" }))).toBe(
        "invalid_prefix",
      );
      const other = mk({ kind: "s3", bucket: "other", prefix: "bk/", sameBucketAsMedia: false });
      expect(other.create({ name: "y", kind: "book", prefix: "bk/a" }).prefix).toBe("bk/a/");
      const local = mk({ kind: "local", dir: "/tmp/x" });
      expect(local.create({ name: "z", kind: "book", prefix: "bk2/a" }).prefix).toBe("bk2/a/");
    } finally {
      env.cleanup();
    }
  });
});
