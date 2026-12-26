import { randomUUID } from "node:crypto";
import { and, asc, count, eq, isNull } from "drizzle-orm";
import { type Db, immediate, type Tx } from "../db/client.js";
import {
  type MusicRequestMode,
  oauthGrants,
  passwordResets,
  type User,
  users,
} from "../db/schema.js";
import type { Clock } from "./clock.js";
import { AuthError, isUniqueViolation } from "./errors.js";
import { revokeUserSessions } from "./sessions.js";

export const USERNAME_PATTERN = /^[a-z0-9._-]{3,32}$/;

/** Usernames are stored lower-case; input is trimmed and lower-cased before validation. */
export function normalizeUsername(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Null if valid, else a message. Pass the normalised name. */
export function validateUsername(name: string): string | null {
  return USERNAME_PATTERN.test(name)
    ? null
    : "username must be 3 to 32 characters of a-z, 0-9, '.', '_' or '-'";
}

export interface CreateUserInput {
  username: string;
  passwordHash: string;
  displayName?: string | null;
  isAdmin?: boolean;
  /** Phase 6: may connect Google Drive (admins always may). */
  canUseDrive?: boolean;
  /** Phase 6: Drive library cap; null/undefined = the server default. */
  maxDriveLibraries?: number | null;
  /** Phase 7: album requests (default `off`). */
  musicRequests?: MusicRequestMode;
  musicRequestsPerDay?: number | null;
}

/** Null if valid (`null`/`undefined` mean "the server default"), else a message. */
export function validateRequestsPerDay(n: number | null | undefined): string | null {
  if (n === null || n === undefined) return null;
  return Number.isInteger(n) && n >= 0 && n <= 10_000
    ? null
    : "musicRequestsPerDay must be an integer from 0 to 10000";
}

export function validateDriveLimit(n: number | null | undefined): string | null {
  if (n === null || n === undefined) return null;
  return Number.isInteger(n) && n >= 0 && n <= 50
    ? null
    : "maxDriveLibraries must be an integer from 0 to 50";
}

/** Insert a user inside an existing transaction (used by invite accept and setup). */
export function insertUser(tx: Tx, now: number, input: CreateUserInput): User {
  const username = normalizeUsername(input.username);
  const bad = validateUsername(username);
  if (bad) throw new AuthError("invalid_username", bad);
  const badLimit = validateDriveLimit(input.maxDriveLibraries);
  if (badLimit) throw new AuthError("invalid_username", badLimit);
  const badPerDay = validateRequestsPerDay(input.musicRequestsPerDay);
  if (badPerDay) throw new AuthError("invalid_username", badPerDay);
  if (tx.select({ id: users.id }).from(users).where(eq(users.username, username)).get()) {
    throw new AuthError("username_taken", "username is already taken");
  }
  try {
    return tx
      .insert(users)
      .values({
        id: randomUUID(),
        username,
        displayName: input.displayName?.trim() || null,
        passwordHash: input.passwordHash,
        isAdmin: input.isAdmin ?? false,
        canUseDrive: input.canUseDrive ?? false,
        maxDriveLibraries: input.maxDriveLibraries ?? null,
        musicRequests: input.musicRequests ?? "off",
        musicRequestsPerDay: input.musicRequestsPerDay ?? null,
        passwordChangedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
  } catch (err) {
    if (isUniqueViolation(err)) throw new AuthError("username_taken", "username is already taken");
    throw err;
  }
}

export interface UsersOptions {
  db: Db;
  now: Clock;
}

/** Remove `admin:*` scopes from every OAuth grant of a user (kept: all other scopes). */
function stripAdminScopes(tx: Tx, userId: string): void {
  const rows = tx
    .select({ id: oauthGrants.id, scopes: oauthGrants.scopes })
    .from(oauthGrants)
    .where(eq(oauthGrants.userId, userId))
    .all();
  for (const g of rows) {
    const kept = g.scopes.split(/\s+/).filter((x) => x && !x.startsWith("admin:"));
    const next = kept.join(" ");
    if (next !== g.scopes) {
      tx.update(oauthGrants).set({ scopes: next }).where(eq(oauthGrants.id, g.id)).run();
    }
  }
}

/**
 * Mark every outstanding reset link of a user used: a link made before the password changed (or
 * the account was disabled) must not still work afterwards.
 */
export function expireUserResets(tx: Tx, userId: string, t: number): void {
  tx.update(passwordResets)
    .set({ usedAt: t })
    .where(and(eq(passwordResets.userId, userId), isNull(passwordResets.usedAt)))
    .run();
}

function activeAdminCount(tx: Tx | Db): number {
  return (
    tx
      .select({ n: count() })
      .from(users)
      .where(and(eq(users.isAdmin, true), isNull(users.disabledAt)))
      .get()?.n ?? 0
  );
}

export function createUsers({ db, now }: UsersOptions) {
  const mustGet = (tx: Tx | Db, id: string): User => {
    const u = tx.select().from(users).where(eq(users.id, id)).get();
    if (!u) throw new AuthError("user_not_found", "user not found");
    return u;
  };
  /** Refuse to remove the last active admin (demote or disable). */
  const guardLastAdmin = (tx: Tx, u: User) => {
    if (u.isAdmin && u.disabledAt === null && activeAdminCount(tx) <= 1) {
      throw new AuthError("last_admin", "cannot remove or disable the last active admin");
    }
  };

  return {
    create(input: CreateUserInput): User {
      return immediate(db, (tx) => insertUser(tx, now(), input));
    },

    getById(id: string): User | undefined {
      return db.select().from(users).where(eq(users.id, id)).get();
    },

    /** Case-insensitive (the column is COLLATE NOCASE and names are stored lower-case). */
    findByUsername(username: string): User | undefined {
      return db
        .select()
        .from(users)
        .where(eq(users.username, normalizeUsername(username)))
        .get();
    },

    list(): User[] {
      return db.select().from(users).orderBy(asc(users.createdAt), asc(users.username)).all();
    },

    count(): number {
      return db.select({ n: count() }).from(users).get()?.n ?? 0;
    },

    countActiveAdmins(): number {
      return activeAdminCount(db);
    },

    update(
      id: string,
      patch: {
        displayName?: string | null;
        isAdmin?: boolean;
        canUseDrive?: boolean;
        maxDriveLibraries?: number | null;
        adminLabel?: string | null;
        musicRequests?: MusicRequestMode;
        musicRequestsPerDay?: number | null;
      },
    ): User {
      const badLimit = validateDriveLimit(patch.maxDriveLibraries);
      if (badLimit) throw new AuthError("invalid_username", badLimit);
      const badPerDay = validateRequestsPerDay(patch.musicRequestsPerDay);
      if (badPerDay) throw new AuthError("invalid_username", badPerDay);
      return immediate(db, (tx) => {
        const u = mustGet(tx, id);
        if (patch.isAdmin === false) guardLastAdmin(tx, u);
        // Demotion: admin scopes leave every connection for good. Re-promotion must not bring
        // them back; the member has to approve (with a fresh 2FA code) again.
        if (patch.isAdmin === false && u.isAdmin) stripAdminScopes(tx, id);
        return tx
          .update(users)
          .set({
            ...(patch.displayName !== undefined
              ? { displayName: patch.displayName?.trim() || null }
              : {}),
            ...(patch.adminLabel !== undefined ? { adminLabel: patch.adminLabel } : {}),
            ...(patch.isAdmin !== undefined ? { isAdmin: patch.isAdmin } : {}),
            ...(patch.canUseDrive !== undefined ? { canUseDrive: patch.canUseDrive } : {}),
            ...(patch.maxDriveLibraries !== undefined
              ? { maxDriveLibraries: patch.maxDriveLibraries }
              : {}),
            ...(patch.musicRequests !== undefined ? { musicRequests: patch.musicRequests } : {}),
            ...(patch.musicRequestsPerDay !== undefined
              ? { musicRequestsPerDay: patch.musicRequestsPerDay }
              : {}),
            updatedAt: now(),
          })
          .where(eq(users.id, id))
          .returning()
          .get();
      });
    },

    /** Replace the stored default-views JSON (already validated and merged by the caller). */
    setPreferences(id: string, preferences: string | null): void {
      immediate(db, (tx) => {
        mustGet(tx, id);
        tx.update(users).set({ preferences, updatedAt: now() }).where(eq(users.id, id)).run();
      });
    },

    /** Disable and revoke every session. Throws `last_admin` if this is the last active admin. */
    disable(id: string): User {
      return immediate(db, (tx) => {
        const u = mustGet(tx, id);
        if (u.disabledAt !== null) return u;
        guardLastAdmin(tx, u);
        const t = now();
        revokeUserSessions(tx, id, t);
        expireUserResets(tx, id, t);
        return tx
          .update(users)
          .set({ disabledAt: t, updatedAt: t })
          .where(eq(users.id, id))
          .returning()
          .get();
      });
    },

    enable(id: string): User {
      return immediate(db, (tx) => {
        mustGet(tx, id);
        return tx
          .update(users)
          .set({ disabledAt: null, updatedAt: now() })
          .where(eq(users.id, id))
          .returning()
          .get();
      });
    },

    /** Replace the stored hash with an upgraded one (same password); no side effects. */
    rehashPassword(id: string, passwordHash: string): void {
      db.update(users).set({ passwordHash }).where(eq(users.id, id)).run();
    },

    /**
     * Store a new password hash. `revoke`: "all" sessions (reset), every session other than
     * `except` (self-service change: the current session stays), or "none". Connected apps (OAuth
     * grants) are revoked in both of the first two cases. Outstanding reset links always expire.
     */
    setPassword(
      id: string,
      passwordHash: string,
      revoke: "all" | { except: string } | "none" = "all",
    ): void {
      immediate(db, (tx) => {
        mustGet(tx, id);
        const t = now();
        tx.update(users)
          .set({ passwordHash, passwordChangedAt: t, updatedAt: t })
          .where(eq(users.id, id))
          .run();
        expireUserResets(tx, id, t);
        if (revoke === "all") revokeUserSessions(tx, id, t);
        else if (revoke !== "none") revokeUserSessions(tx, id, t, revoke.except);
      });
    },
  };
}

export type UsersService = ReturnType<typeof createUsers>;
