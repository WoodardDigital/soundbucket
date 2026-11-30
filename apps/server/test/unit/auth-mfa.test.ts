import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DecryptError } from "../../src/auth/crypto.js";
import { normalizeRecoveryCode } from "../../src/auth/recovery-codes.js";
import { createAuthServices } from "../../src/auth/services.js";
import { timeStep, totpAt } from "../../src/auth/totp.js";
import { makeAuthEnv } from "../helpers/auth-env.js";

let env: ReturnType<typeof makeAuthEnv>;
let userId: string;
beforeEach(() => {
  env = makeAuthEnv();
  userId = env.svc.users.create({ username: "mfauser", passwordHash: "h" }).id;
});
afterEach(() => env.cleanup());

const codeAt = (secret: string, stepOffset = 0) =>
  totpAt(secret, (timeStep(env.clock.t) + stepOffset) * 30_000);

function enrol() {
  const { secret } = env.svc.mfa.beginEnrolment(userId);
  const res = env.svc.mfa.confirmEnrolment(userId, codeAt(secret));
  if (!res.ok) throw new Error("enrol failed");
  return { secret, recoveryCodes: res.recoveryCodes };
}

describe("TOTP enrolment", () => {
  it("begin returns a secret and otpauth URI, stores it encrypted and pending", () => {
    const b = env.svc.mfa.beginEnrolment(userId);
    expect(b.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(b.otpauthUri).toContain("otpauth://totp/SoundBucket:mfauser");
    const row = env.opened.sqlite.prepare("SELECT * FROM users WHERE id = ?").get(userId) as Record<
      string,
      unknown
    >;
    expect(row.totp_enabled_at).toBeNull();
    expect(row.totp_secret_enc).toBeNull();
    expect(String(row.totp_pending_enc)).toMatch(/^v1:/);
    expect(JSON.stringify(row)).not.toContain(b.secret);
    expect(env.svc.mfa.isEnabled(userId)).toBe(false);
  });

  it("a newer begin replaces the pending secret", () => {
    const first = env.svc.mfa.beginEnrolment(userId);
    const second = env.svc.mfa.beginEnrolment(userId);
    expect(second.secret).not.toBe(first.secret);
    expect(env.svc.mfa.confirmEnrolment(userId, codeAt(first.secret))).toEqual({
      ok: false,
      reason: "invalid_code",
    });
    expect(env.svc.mfa.confirmEnrolment(userId, codeAt(second.secret)).ok).toBe(true);
  });

  it("confirm without begin, or with a wrong code, fails and leaves TOTP off", () => {
    expect(env.svc.mfa.confirmEnrolment(userId, "123456")).toEqual({
      ok: false,
      reason: "no_pending",
    });
    env.svc.mfa.beginEnrolment(userId);
    expect(env.svc.mfa.confirmEnrolment(userId, "000000").ok).toBe(false);
    expect(env.svc.mfa.isEnabled(userId)).toBe(false);
  });

  it("confirm enables TOTP, returns 10 recovery codes, releases only the confirming session", () => {
    const current = env.svc.sessions.create({ userId, kind: "web", mfaPending: true });
    const other = env.svc.sessions.create({ userId, kind: "device", mfaPending: true });
    const full = env.svc.sessions.create({ userId, kind: "web" });
    const { secret } = env.svc.mfa.beginEnrolment(userId);
    const res = env.svc.mfa.confirmEnrolment(userId, codeAt(secret), current.session.id);
    if (!res.ok) throw new Error("enrol failed");
    expect(res.recoveryCodes).toHaveLength(10);
    expect(env.svc.mfa.isEnabled(userId)).toBe(true);
    expect(env.svc.mfa.remainingRecoveryCodes(userId)).toBe(10);
    expect(env.svc.sessions.resolve(current.token)?.session.mfaPending).toBe(false);
    // another restricted session only proved the password: it is ended, not promoted
    expect(env.svc.sessions.resolve(other.token)).toBeNull();
    expect(env.svc.sessions.resolve(full.token)?.session.mfaPending).toBe(false);
    expect(env.svc.mfa.beginEnrolment(userId).secret).toBeTruthy();
  });

  it("the confirming code cannot be replayed as a login code", () => {
    const { secret } = enrol();
    expect(env.svc.mfa.verifyCode(userId, codeAt(secret))).toBe(false);
  });
});

describe("TOTP login verification", () => {
  it("accepts a fresh code once; replay and older steps are refused", () => {
    const { secret } = enrol();
    env.clock.t += 60_000; // two steps later
    const c = codeAt(secret);
    expect(env.svc.mfa.verifyCode(userId, c)).toBe(true);
    expect(env.svc.mfa.verifyCode(userId, c)).toBe(false);
    expect(env.svc.mfa.verifyCode(userId, codeAt(secret, -1))).toBe(false);
    expect(env.svc.mfa.verifyCode(userId, codeAt(secret, 1))).toBe(true);
  });

  it("tolerates one step of drift but not two", () => {
    const { secret } = enrol();
    env.clock.t += 5 * 60_000;
    expect(env.svc.mfa.verifyCode(userId, codeAt(secret, -2))).toBe(false);
    expect(env.svc.mfa.verifyCode(userId, codeAt(secret, -1))).toBe(true);
  });

  it("is false when TOTP is not enabled and for wrong codes", () => {
    expect(env.svc.mfa.verifyCode(userId, "123456")).toBe(false);
    enrol();
    env.clock.t += 60_000;
    expect(env.svc.mfa.verifyCode(userId, "abcdef")).toBe(false);
  });

  it("throws DecryptError (not a wrong-code result) when the secret key changed", () => {
    const { secret } = enrol();
    const rekeyed = createAuthServices({
      db: env.opened.db,
      now: () => env.clock.t,
      config: {
        secretKey: "a-different-key-that-is-also-long-enough-12345",
        auth: {
          requireTotp: "admins",
          sessionIdleDays: 30,
          sessionMaxDays: 90,
          inviteDefaultHours: 72,
          cookieSecure: false,
          auditRetentionDays: 180,
        },
      },
    });
    env.clock.t += 60_000;
    expect(() => rekeyed.mfa.verifyCode(userId, codeAt(secret))).toThrow(DecryptError);
    // The original key still works on the same data.
    expect(env.svc.mfa.verifyCode(userId, codeAt(secret))).toBe(true);
  });

  it("a ciphertext cannot be moved to another user (AAD binds the user id)", () => {
    const { secret } = enrol();
    const other = env.svc.users.create({ username: "other", passwordHash: "h" });
    env.opened.sqlite
      .prepare(
        "UPDATE users SET totp_secret_enc = (SELECT totp_secret_enc FROM users WHERE id = ?), totp_enabled_at = 1 WHERE id = ?",
      )
      .run(userId, other.id);
    expect(() => env.svc.mfa.verifyCode(other.id, codeAt(secret))).toThrow(DecryptError);
  });
});

describe("TOTP disable and reset", () => {
  it("disable clears secret, step and recovery codes", () => {
    enrol();
    env.svc.mfa.disable(userId);
    expect(env.svc.mfa.isEnabled(userId)).toBe(false);
    expect(env.svc.mfa.remainingRecoveryCodes(userId)).toBe(0);
    const row = env.opened.sqlite.prepare("SELECT * FROM users WHERE id = ?").get(userId) as Record<
      string,
      unknown
    >;
    expect(row).toMatchObject({
      totp_secret_enc: null,
      totp_last_step: null,
      totp_pending_enc: null,
    });
  });

  it("admin reset also revokes sessions", () => {
    enrol();
    const { token } = env.svc.sessions.create({ userId, kind: "web" });
    env.svc.mfa.adminReset(userId);
    expect(env.svc.mfa.isEnabled(userId)).toBe(false);
    expect(env.svc.sessions.resolve(token)).toBeNull();
  });
});

describe("recovery codes", () => {
  it("each code works exactly once, tolerant of case and separators", () => {
    const { recoveryCodes } = enrol();
    const [a, b] = recoveryCodes as [string, string];
    expect(env.svc.mfa.consumeRecoveryCode(userId, a.toUpperCase().replace("-", " "))).toBe(true);
    expect(env.svc.mfa.consumeRecoveryCode(userId, a)).toBe(false);
    expect(env.svc.mfa.remainingRecoveryCodes(userId)).toBe(9);
    expect(env.svc.mfa.consumeRecoveryCode(userId, b.replace("-", ""))).toBe(true);
    expect(env.svc.mfa.consumeRecoveryCode(userId, "zzzzz-zzzzz")).toBe(false);
    expect(env.svc.mfa.consumeRecoveryCode(userId, "garbage")).toBe(false);
  });

  it("stores HMACs only, never the plaintext", () => {
    const { recoveryCodes } = enrol();
    const rows = JSON.stringify(env.opened.sqlite.prepare("SELECT * FROM recovery_codes").all());
    for (const c of recoveryCodes) {
      expect(rows).not.toContain(c);
      expect(rows).not.toContain(normalizeRecoveryCode(c)?.replace("-", "") ?? "?");
      expect(rows).toContain(env.svc.secrets.recoveryCodeHmac(c));
    }
  });

  it("codes are per user", () => {
    const { recoveryCodes } = enrol();
    const other = env.svc.users.create({ username: "other", passwordHash: "h" });
    expect(env.svc.mfa.consumeRecoveryCode(other.id, recoveryCodes[0] ?? "")).toBe(false);
  });

  it("regenerating replaces the whole set", () => {
    const { recoveryCodes: old } = enrol();
    const fresh = env.svc.mfa.regenerateRecoveryCodes(userId);
    expect(fresh).toHaveLength(10);
    expect(env.svc.mfa.remainingRecoveryCodes(userId)).toBe(10);
    expect(env.svc.mfa.consumeRecoveryCode(userId, old[0] ?? "")).toBe(false);
    expect(env.svc.mfa.consumeRecoveryCode(userId, fresh[0] ?? "")).toBe(true);
  });

  it("different SB_SECRET_KEY: stored recovery codes no longer match", () => {
    const { recoveryCodes } = enrol();
    const rotated = makeAuthEnv({}, "a-different-key-that-is-also-long-enough-12345");
    try {
      expect(rotated.svc.secrets.recoveryCodeHmac(recoveryCodes[0] ?? "")).not.toBe(
        env.svc.secrets.recoveryCodeHmac(recoveryCodes[0] ?? ""),
      );
    } finally {
      rotated.cleanup();
    }
  });
});
