import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { type Db, immediate } from "../db/client.js";
import { recoveryCodes, sessions, users } from "../db/schema.js";
import type { Clock } from "./clock.js";
import type { Secrets } from "./crypto.js";
import { AuthError } from "./errors.js";
import { generateRecoveryCodes, normalizeRecoveryCode } from "./recovery-codes.js";
import { revokeUserSessions } from "./sessions.js";
import { generateTotpSecret, otpauthUri, verifyTotp } from "./totp.js";

export type ConfirmResult =
  | { ok: true; recoveryCodes: string[] }
  | { ok: false; reason: "no_pending" | "invalid_code" };

/**
 * TOTP enrolment state and recovery codes. Secrets are AES-GCM encrypted with the user id as
 * AAD, so a ciphertext cannot be moved to another user's row.
 *
 * `verifyCode` / `confirmEnrolment` throw DecryptError when SB_SECRET_KEY does not match the
 * data (e.g. restored backup with a different key); callers should log that clearly and fail
 * the login rather than crash.
 */
export function createMfa({ db, now, secrets }: { db: Db; now: Clock; secrets: Secrets }) {
  const getUser = (id: string) => {
    const u = db.select().from(users).where(eq(users.id, id)).get();
    if (!u) throw new AuthError("user_not_found", "user not found");
    return u;
  };

  const storeRecoveryCodes = (tx: Pick<Db, "delete" | "insert">, userId: string): string[] => {
    const codes = generateRecoveryCodes();
    tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)).run();
    tx.insert(recoveryCodes)
      .values(codes.map((c) => ({ userId, codeHmac: secrets.recoveryCodeHmac(c) })))
      .run();
    return codes;
  };

  return {
    /** Start (or restart) enrolment; any earlier pending secret is replaced. */
    beginEnrolment(userId: string): { secret: string; otpauthUri: string } {
      const user = getUser(userId);
      const secret = generateTotpSecret();
      db.update(users)
        .set({ totpPendingEnc: secrets.encrypt(secret, userId), updatedAt: now() })
        .where(eq(users.id, userId))
        .run();
      return { secret, otpauthUri: otpauthUri({ secret, account: user.username }) };
    },

    /**
     * Check `code` against the pending secret. On success TOTP becomes enabled, the code's step
     * is recorded (no replay) and recovery codes are (re)generated and returned once. Only the
     * session that proved the code (`currentSessionId`) is released from `mfa_pending`; the
     * user's other restricted sessions only ever proved the password, so they are revoked.
     */
    confirmEnrolment(userId: string, code: string, currentSessionId?: string): ConfirmResult {
      return immediate(db, (tx) => {
        const user = tx.select().from(users).where(eq(users.id, userId)).get();
        if (!user) throw new AuthError("user_not_found", "user not found");
        if (!user.totpPendingEnc) return { ok: false, reason: "no_pending" };
        const secret = secrets.decrypt(user.totpPendingEnc, userId);
        const res = verifyTotp(secret, code, { nowMs: now() });
        if (!res.ok) return { ok: false, reason: "invalid_code" };
        const t = now();
        tx.update(users)
          .set({
            totpSecretEnc: user.totpPendingEnc,
            totpPendingEnc: null,
            totpEnabledAt: t,
            totpLastStep: res.step,
            updatedAt: t,
          })
          .where(eq(users.id, userId))
          .run();
        const codes = storeRecoveryCodes(tx, userId);
        if (currentSessionId) {
          tx.update(sessions)
            .set({ mfaPending: false })
            .where(and(eq(sessions.id, currentSessionId), eq(sessions.userId, userId)))
            .run();
        }
        tx.update(sessions)
          .set({ revokedAt: t })
          .where(
            and(
              eq(sessions.userId, userId),
              eq(sessions.mfaPending, true),
              isNull(sessions.revokedAt),
              currentSessionId ? ne(sessions.id, currentSessionId) : undefined,
            ),
          )
          .run();
        return { ok: true, recoveryCodes: codes };
      });
    },

    isEnabled(userId: string): boolean {
      return getUser(userId).totpEnabledAt !== null;
    },

    /**
     * Verify a login/sensitive-action code for an enrolled user. Accepts only a step newer than
     * the last accepted one, and records it atomically (two parallel requests with the same code
     * cannot both succeed). False when TOTP is not enabled.
     */
    verifyCode(userId: string, code: string): boolean {
      const user = getUser(userId);
      if (!user.totpSecretEnc || user.totpEnabledAt === null) return false;
      const secret = secrets.decrypt(user.totpSecretEnc, userId);
      const res = verifyTotp(secret, code, { nowMs: now(), lastStep: user.totpLastStep });
      if (!res.ok) return false;
      const changed = db
        .update(users)
        .set({ totpLastStep: res.step })
        .where(
          and(
            eq(users.id, userId),
            sql`(${users.totpLastStep} IS NULL OR ${users.totpLastStep} < ${res.step})`,
          ),
        )
        .run().changes;
      return changed > 0;
    },

    /** Turn TOTP off: secret, pending secret, last step and recovery codes are removed. */
    disable(userId: string): void {
      immediate(db, (tx) => {
        tx.update(users)
          .set({
            totpSecretEnc: null,
            totpPendingEnc: null,
            totpEnabledAt: null,
            totpLastStep: null,
            updatedAt: now(),
          })
          .where(eq(users.id, userId))
          .run();
        tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)).run();
      });
    },

    /** Admin reset: like `disable`, and every session of the user is revoked. */
    adminReset(userId: string): void {
      immediate(db, (tx) => {
        tx.update(users)
          .set({
            totpSecretEnc: null,
            totpPendingEnc: null,
            totpEnabledAt: null,
            totpLastStep: null,
            updatedAt: now(),
          })
          .where(eq(users.id, userId))
          .run();
        tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)).run();
        revokeUserSessions(tx, userId, now());
      });
    },

    /** Replace the whole set; the plaintext codes are returned once. */
    regenerateRecoveryCodes(userId: string): string[] {
      return immediate(db, (tx) => storeRecoveryCodes(tx, userId));
    },

    /** Consume a recovery code (case/dash/space tolerant). True once per code. */
    consumeRecoveryCode(userId: string, input: string): boolean {
      const code = normalizeRecoveryCode(input);
      if (!code) return false;
      const hmac = secrets.recoveryCodeHmac(code);
      return (
        db
          .update(recoveryCodes)
          .set({ usedAt: now() })
          .where(
            and(
              eq(recoveryCodes.userId, userId),
              eq(recoveryCodes.codeHmac, hmac),
              isNull(recoveryCodes.usedAt),
            ),
          )
          .run().changes > 0
      );
    },

    remainingRecoveryCodes(userId: string): number {
      return db
        .select({ id: recoveryCodes.id })
        .from(recoveryCodes)
        .where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt)))
        .all().length;
    },
  };
}

export type MfaService = ReturnType<typeof createMfa>;
