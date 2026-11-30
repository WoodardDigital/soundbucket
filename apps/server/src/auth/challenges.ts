import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { type Db, immediate } from "../db/client.js";
import { type LoginChallenge, loginChallenges, type SessionKind } from "../db/schema.js";
import type { Clock } from "./clock.js";
import { hashToken, randomToken } from "./crypto.js";

export const CHALLENGE_TTL_MS = 5 * 60_000;
export const CHALLENGE_MAX_ATTEMPTS = 5;

export type ChallengeAttempt =
  | { ok: true; challenge: LoginChallenge; attemptsLeft: number }
  | { ok: false; reason: "invalid" | "expired" | "exhausted" };

export function createChallenges({
  db,
  now,
  ttlMs = CHALLENGE_TTL_MS,
  maxAttempts = CHALLENGE_MAX_ATTEMPTS,
}: {
  db: Db;
  now: Clock;
  ttlMs?: number;
  maxAttempts?: number;
}) {
  return {
    /** Password was OK; the returned token proves it until the TOTP step. */
    create(input: { userId: string; kind: SessionKind; deviceName?: string | null }): {
      token: string;
      challenge: LoginChallenge;
    } {
      const token = randomToken(32);
      const challenge = db
        .insert(loginChallenges)
        .values({
          id: randomUUID(),
          tokenHash: hashToken(token),
          userId: input.userId,
          kind: input.kind,
          deviceName: input.deviceName ?? null,
          expiresAt: now() + ttlMs,
        })
        .returning()
        .get();
      return { token, challenge };
    },

    /**
     * Spend one attempt (call BEFORE checking the code, so parallel guesses are still bounded).
     * Exhausted or expired challenges are deleted.
     */
    beginAttempt(token: string): ChallengeAttempt {
      return immediate(db, (tx) => {
        const c = tx
          .select()
          .from(loginChallenges)
          .where(eq(loginChallenges.tokenHash, hashToken(token)))
          .get();
        if (!c) return { ok: false, reason: "invalid" };
        if (c.expiresAt <= now()) {
          tx.delete(loginChallenges).where(eq(loginChallenges.id, c.id)).run();
          return { ok: false, reason: "expired" };
        }
        if (c.attempts >= maxAttempts) {
          tx.delete(loginChallenges).where(eq(loginChallenges.id, c.id)).run();
          return { ok: false, reason: "exhausted" };
        }
        const attempts = c.attempts + 1;
        tx.update(loginChallenges)
          .set({ attempts: sql`${loginChallenges.attempts} + 1` })
          .where(eq(loginChallenges.id, c.id))
          .run();
        return { ok: true, challenge: { ...c, attempts }, attemptsLeft: maxAttempts - attempts };
      });
    },

    /** Login finished (or was abandoned): remove the challenge. */
    complete(id: string): void {
      db.delete(loginChallenges).where(eq(loginChallenges.id, id)).run();
    },
  };
}

export type ChallengesService = ReturnType<typeof createChallenges>;
