import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { type Db, immediate } from "../db/client.js";
import { passwordResets, users } from "../db/schema.js";
import type { Clock } from "./clock.js";
import { hashToken, randomToken } from "./crypto.js";
import { revokeUserSessions } from "./sessions.js";
import { expireUserResets } from "./users.js";

export const RESET_TTL_MS = 24 * 3_600_000;

export type ResetResult =
  | { ok: true; userId: string }
  | { ok: false; reason: "invalid" | "expired" | "used" };

export function createResets({
  db,
  now,
  ttlMs = RESET_TTL_MS,
}: {
  db: Db;
  now: Clock;
  ttlMs?: number;
}) {
  return {
    /** Replaces any unused earlier reset of the user. The token is returned once. */
    create(input: { userId: string; createdBy?: string | null; ttlMs?: number }): {
      token: string;
      expiresAt: number;
    } {
      const token = randomToken(32);
      const t = now();
      const expiresAt = t + (input.ttlMs ?? ttlMs);
      immediate(db, (tx) => {
        tx.update(passwordResets)
          .set({ usedAt: t })
          .where(and(eq(passwordResets.userId, input.userId), isNull(passwordResets.usedAt)))
          .run();
        tx.insert(passwordResets)
          .values({
            id: randomUUID(),
            tokenHash: hashToken(token),
            userId: input.userId,
            createdBy: input.createdBy ?? null,
            createdAt: t,
            expiresAt,
          })
          .run();
      });
      return { token, expiresAt };
    },

    /** Non-consuming check (for a "link still valid?" page). */
    validate(token: string): ResetResult {
      const r = db
        .select()
        .from(passwordResets)
        .where(eq(passwordResets.tokenHash, hashToken(token)))
        .get();
      if (!r) return { ok: false, reason: "invalid" };
      if (r.usedAt !== null) return { ok: false, reason: "used" };
      if (r.expiresAt <= now()) return { ok: false, reason: "expired" };
      return { ok: true, userId: r.userId };
    },

    /**
     * Single use: marks the token used, stores the new password hash and revokes ALL of the
     * user's sessions, atomically. Hash the new password BEFORE calling.
     */
    consume(token: string, newPasswordHash: string): ResetResult {
      return immediate(db, (tx) => {
        const r = tx
          .select()
          .from(passwordResets)
          .where(eq(passwordResets.tokenHash, hashToken(token)))
          .get();
        const t = now();
        if (!r) return { ok: false, reason: "invalid" };
        if (r.usedAt !== null) return { ok: false, reason: "used" };
        if (r.expiresAt <= t) return { ok: false, reason: "expired" };
        const claimed = tx
          .update(passwordResets)
          .set({ usedAt: t })
          .where(and(eq(passwordResets.id, r.id), isNull(passwordResets.usedAt)))
          .run().changes;
        if (claimed !== 1) return { ok: false, reason: "used" };
        // Any other link still open for this user dies with the password it was made to replace.
        expireUserResets(tx, r.userId, t);
        tx.update(users)
          .set({ passwordHash: newPasswordHash, passwordChangedAt: t, updatedAt: t })
          .where(eq(users.id, r.userId))
          .run();
        revokeUserSessions(tx, r.userId, t);
        return { ok: true, userId: r.userId };
      });
    },
  };
}

export type ResetsService = ReturnType<typeof createResets>;
