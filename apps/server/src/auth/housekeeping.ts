import { and, isNotNull, lt, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { invites, loginChallenges, passwordResets, sessions } from "../db/schema.js";
import type { AuditService } from "./audit.js";
import type { Clock } from "./clock.js";
import { pruneOAuth } from "./oauth.js";

export interface HousekeepingResult {
  sessions: number;
  challenges: number;
  invites: number;
  resets: number;
  auditEvents: number;
}

/** Revoked sessions are kept a little while so "session revoked" is still explainable. */
const REVOKED_KEEP_MS = 24 * 3_600_000;

/** Delete expired sessions, challenges, invites, resets and old audit events. */
export function createHousekeeping({
  db,
  now,
  audit,
  auditRetentionDays,
}: {
  db: Db;
  now: Clock;
  audit: AuditService;
  auditRetentionDays: number;
}) {
  return {
    run(): HousekeepingResult {
      const t = now();
      // Phase 9a: expired OAuth codes and tokens, old revoked grants, clients nobody used.
      pruneOAuth(db, t);
      return {
        sessions: db
          .delete(sessions)
          .where(
            or(
              lt(sessions.absoluteExpiresAt, t),
              lt(sessions.idleExpiresAt, t),
              and(isNotNull(sessions.revokedAt), lt(sessions.revokedAt, t - REVOKED_KEEP_MS)),
            ),
          )
          .run().changes,
        challenges: db.delete(loginChallenges).where(lt(loginChallenges.expiresAt, t)).run()
          .changes,
        invites: db.delete(invites).where(lt(invites.expiresAt, t)).run().changes,
        resets: db
          .delete(passwordResets)
          .where(or(lt(passwordResets.expiresAt, t), isNotNull(passwordResets.usedAt)))
          .run().changes,
        auditEvents: audit.prune(auditRetentionDays),
      };
    },
  };
}

export type Housekeeping = ReturnType<typeof createHousekeeping>;
