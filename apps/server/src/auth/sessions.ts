import { randomUUID } from "node:crypto";
import { and, count, desc, eq, gt, isNull, ne } from "drizzle-orm";
import type { Db, DbOrTx } from "../db/client.js";
import { loginChallenges, type Session, type SessionKind, sessions, users } from "../db/schema.js";
import type { Clock } from "./clock.js";
import { hashToken, randomToken } from "./crypto.js";
import { revokeUserOAuth } from "./oauth.js";

const DAY_MS = 86_400_000;

export interface SessionsOptions {
  db: Db;
  now: Clock;
  idleDays: number;
  maxDays: number;
  /** Minimum gap between sliding updates of one session. Default 60 s. */
  touchIntervalMs?: number;
}

export interface CreateSessionInput {
  userId: string;
  kind: SessionKind;
  deviceName?: string | null;
  userAgent?: string | null;
  ip?: string | null;
  mfaPending?: boolean;
}

export interface ResolvedSession {
  session: Session;
  user: typeof users.$inferSelect;
  /** True when this call slid the idle expiry (callers may then refresh the cookie's Max-Age). */
  touched: boolean;
}

/**
 * Revoke a user's live sessions inside any transaction. Returns how many were revoked. Pending
 * login challenges (password proven, TOTP outstanding) are dropped too: they stand for a password
 * check that a reset/change/disable/TOTP reset has just invalidated.
 */
export function revokeUserSessions(
  db: DbOrTx,
  userId: string,
  nowMs: number,
  exceptSessionId?: string,
): number {
  db.delete(loginChallenges).where(eq(loginChallenges.userId, userId)).run();
  // Connected apps (OAuth grants) always go with this (disable, reset, TOTP reset, admin end
  // sessions, a member's own password change). `exceptSessionId` only spares the one session the
  // change was made from; every other device is signed out too.
  revokeUserOAuth(db, userId, nowMs);
  const where = and(
    eq(sessions.userId, userId),
    isNull(sessions.revokedAt),
    exceptSessionId ? ne(sessions.id, exceptSessionId) : undefined,
  );
  return db.update(sessions).set({ revokedAt: nowMs }).where(where).run().changes;
}

export function createSessions(opts: SessionsOptions) {
  const { db, now } = opts;
  const idleMs = opts.idleDays * DAY_MS;
  const maxMs = opts.maxDays * DAY_MS;
  const touchMs = opts.touchIntervalMs ?? 60_000;

  return {
    /** Cookie Max-Age for web sessions, in seconds (the idle window). */
    idleSeconds: Math.floor(idleMs / 1000),

    /** Always a fresh session with a fresh token. The token is returned once; only its hash is stored. */
    create(input: CreateSessionInput): { token: string; session: Session } {
      const t = now();
      const token = randomToken(32);
      const absolute = t + maxMs;
      const row: typeof sessions.$inferInsert = {
        id: randomUUID(),
        userId: input.userId,
        tokenHash: hashToken(token),
        kind: input.kind,
        deviceName: input.deviceName ?? null,
        userAgent: input.userAgent?.slice(0, 512) ?? null,
        ip: input.ip ?? null,
        mfaPending: input.mfaPending ?? false,
        createdAt: t,
        lastSeenAt: t,
        idleExpiresAt: Math.min(t + idleMs, absolute),
        absoluteExpiresAt: absolute,
      };
      const session = db.insert(sessions).values(row).returning().get();
      return { token, session };
    },

    /**
     * Look up a session by its bearer/cookie token. Null if unknown, revoked, idle- or
     * absolute-expired, or the user is disabled. Slides the idle expiry (and last_seen/ip) at
     * most once per `touchIntervalMs`.
     */
    resolve(
      token: string,
      ctx: {
        ip?: string | null;
        /** Refuse a session this returns false for, before it is touched (cookie-name rules). */
        accept?: (session: Session) => boolean;
      } = {},
    ): ResolvedSession | null {
      if (!token) return null;
      const row = db
        .select({ session: sessions, user: users })
        .from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId))
        .where(eq(sessions.tokenHash, hashToken(token)))
        .get();
      if (!row) return null;
      const { user } = row;
      let { session } = row;
      const t = now();
      if (session.revokedAt !== null) return null;
      if (session.idleExpiresAt <= t || session.absoluteExpiresAt <= t) return null;
      if (user.disabledAt !== null) return null;
      if (ctx.accept && !ctx.accept(session)) return null;

      let touched = false;
      if (t - session.lastSeenAt >= touchMs) {
        touched = true;
        const idleExpiresAt = Math.min(t + idleMs, session.absoluteExpiresAt);
        const ip = ctx.ip ?? session.ip;
        db.update(sessions)
          .set({ lastSeenAt: t, idleExpiresAt, ip })
          .where(eq(sessions.id, session.id))
          .run();
        session = { ...session, lastSeenAt: t, idleExpiresAt, ip };
      }
      return { session, user, touched };
    },

    get(id: string): Session | undefined {
      return db.select().from(sessions).where(eq(sessions.id, id)).get();
    },

    /** Revoke one session by id (admin/system). True if a live session was revoked. */
    revoke(id: string): boolean {
      return (
        db
          .update(sessions)
          .set({ revokedAt: now() })
          .where(and(eq(sessions.id, id), isNull(sessions.revokedAt)))
          .run().changes > 0
      );
    },

    /** Revoke a session only if it belongs to `userId` (self-service). */
    revokeOwn(userId: string, id: string): boolean {
      return (
        db
          .update(sessions)
          .set({ revokedAt: now() })
          .where(and(eq(sessions.id, id), eq(sessions.userId, userId), isNull(sessions.revokedAt)))
          .run().changes > 0
      );
    },

    revokeAll(userId: string): number {
      return revokeUserSessions(db, userId, now());
    },

    /** Everything except `exceptId` (e.g. after a password change). */
    revokeOthers(userId: string, exceptId: string): number {
      return revokeUserSessions(db, userId, now(), exceptId);
    },

    /** Live (not revoked, not expired) sessions of a user, newest activity first. */
    listForUser(userId: string): Session[] {
      const t = now();
      return db
        .select()
        .from(sessions)
        .where(
          and(
            eq(sessions.userId, userId),
            isNull(sessions.revokedAt),
            gt(sessions.idleExpiresAt, t),
            gt(sessions.absoluteExpiresAt, t),
          ),
        )
        .orderBy(desc(sessions.lastSeenAt))
        .all();
    },

    /**
     * Addresses (`sessions.ip`) of the live sessions of the user with this name; empty for an
     * unknown or disabled name. One query whether or not the name exists.
     */
    liveIpsForUsername(username: string): string[] {
      const t = now();
      return db
        .select({ ip: sessions.ip })
        .from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId))
        .where(
          and(
            // Same normalisation as `normalizeUsername` (users.ts imports this module).
            eq(users.username, username.trim().toLowerCase()),
            isNull(users.disabledAt),
            isNull(sessions.revokedAt),
            gt(sessions.idleExpiresAt, t),
            gt(sessions.absoluteExpiresAt, t),
          ),
        )
        .all()
        .flatMap((r) => (r.ip ? [r.ip] : []));
    },

    /** Live sessions across all users (for the metrics gauge). */
    countActive(): number {
      const t = now();
      const row = db
        .select({ n: count() })
        .from(sessions)
        .where(
          and(
            isNull(sessions.revokedAt),
            gt(sessions.idleExpiresAt, t),
            gt(sessions.absoluteExpiresAt, t),
          ),
        )
        .get();
      return row?.n ?? 0;
    },
  };
}

export type SessionsService = ReturnType<typeof createSessions>;
