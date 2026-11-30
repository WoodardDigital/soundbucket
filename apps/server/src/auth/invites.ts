import { randomUUID } from "node:crypto";
import { desc, eq, sql } from "drizzle-orm";
import { type Db, immediate } from "../db/client.js";
import {
  type Invite,
  invites as invitesTable,
  LIBRARY_ROLES,
  type LibraryRole,
  libraries,
  libraryGrants,
  type MusicRequestMode,
  type User,
  users as usersTable,
} from "../db/schema.js";
import type { Clock } from "./clock.js";
import { hashToken, randomToken } from "./crypto.js";
import { AuthError } from "./errors.js";
import { insertUser, validateDriveLimit, validateRequestsPerDay } from "./users.js";

export interface InviteGrant {
  libraryId: string;
  role: LibraryRole;
  canDownload: boolean;
  /** Phase 5; entries stored before it mean `false`. */
  canUpload?: boolean;
}

export type InviteStatus = "ok" | "expired" | "revoked" | "used_up";

export function inviteStatus(inv: Invite, nowMs: number): InviteStatus {
  if (inv.revokedAt !== null) return "revoked";
  if (inv.expiresAt <= nowMs) return "expired";
  if (inv.uses >= inv.maxUses) return "used_up";
  return "ok";
}

export function parseGrants(inv: Pick<Invite, "grantsJson">): InviteGrant[] {
  try {
    const raw = JSON.parse(inv.grantsJson) as unknown;
    return Array.isArray(raw) ? (raw as InviteGrant[]) : [];
  } catch {
    return [];
  }
}

export interface CreateInviteInput {
  createdBy: string;
  expiresInHours?: number;
  maxUses?: number;
  makeAdmin?: boolean;
  grants?: { libraryId: string; role: LibraryRole; canDownload?: boolean; canUpload?: boolean }[];
  /** Phase 5 allowances copied to the new user on accept (ignored for `makeAdmin`). */
  maxLibraries?: number;
  maxStorageBytes?: number;
  /** Phase 6: copied to the new user on accept (ignored for `makeAdmin`: admins always may). */
  canUseDrive?: boolean;
  maxDriveLibraries?: number | null;
  /** Phase 7: copied to the new user on accept (ignored for `makeAdmin`). */
  musicRequests?: MusicRequestMode;
  musicRequestsPerDay?: number | null;
  note?: string | null;
}

export type LookupResult =
  | { status: "ok"; invite: Invite }
  | { status: "unknown" | "expired" | "revoked" | "used_up"; invite?: Invite };

const STATUS_CODE = {
  expired: "invite_expired",
  revoked: "invite_revoked",
  used_up: "invite_used_up",
} as const;

export function createInvites({
  db,
  now,
  defaultHours,
}: {
  db: Db;
  now: Clock;
  defaultHours: number;
}) {
  const lookup = (code: string, d: Db | Parameters<Parameters<Db["transaction"]>[0]>[0]) => {
    const invite = d
      .select()
      .from(invitesTable)
      .where(eq(invitesTable.codeHash, hashToken(code)))
      .get();
    if (!invite) return { status: "unknown" } as const;
    const status = inviteStatus(invite, now());
    return { status, invite } as LookupResult;
  };

  return {
    /** The plaintext `code` is returned once; only its hash is stored. */
    create(input: CreateInviteInput): { invite: Invite; code: string } {
      const hours = input.expiresInHours ?? defaultHours;
      const maxUses = input.maxUses ?? 1;
      if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000) {
        throw new AuthError("invalid_invite", "maxUses must be an integer between 1 and 1000");
      }
      if (!(hours > 0) || hours > 24 * 365) {
        throw new AuthError("invalid_invite", "expiry must be between 1 hour and 1 year");
      }
      const grants: InviteGrant[] = (input.grants ?? []).map((g) => {
        if (!LIBRARY_ROLES.includes(g.role)) throw new AuthError("invalid_role", "invalid role");
        return {
          libraryId: g.libraryId,
          role: g.role,
          canDownload: g.canDownload ?? true,
          canUpload: g.canUpload ?? false,
        };
      });
      const maxLibraries = input.maxLibraries ?? 0;
      const maxStorageBytes = input.maxStorageBytes ?? 0;
      if (!Number.isInteger(maxLibraries) || maxLibraries < 0 || maxLibraries > 1000) {
        throw new AuthError("invalid_invite", "maxLibraries must be an integer from 0 to 1000");
      }
      if (!Number.isInteger(maxStorageBytes) || maxStorageBytes < 0 || maxStorageBytes > 2 ** 50) {
        throw new AuthError("invalid_invite", "maxStorageBytes must be an integer from 0 to 2^50");
      }
      const badDrive = validateDriveLimit(input.maxDriveLibraries);
      if (badDrive) throw new AuthError("invalid_invite", badDrive);
      const badPerDay = validateRequestsPerDay(input.musicRequestsPerDay);
      if (badPerDay) throw new AuthError("invalid_invite", badPerDay);
      // One grant per library (it is the grant table's primary key; accept would fail forever).
      if (new Set(grants.map((g) => g.libraryId)).size !== grants.length) {
        throw new AuthError("invalid_invite", "each library may appear only once in grants");
      }
      const code = randomToken(32);
      return immediate(db, (tx) => {
        const known = new Set(
          tx
            .select({ id: libraries.id })
            .from(libraries)
            .all()
            .map((r) => r.id),
        );
        for (const g of grants) {
          if (!known.has(g.libraryId)) {
            throw new AuthError("unknown_library", `unknown library ${g.libraryId}`);
          }
        }
        const t = now();
        const invite = tx
          .insert(invitesTable)
          .values({
            id: randomUUID(),
            codeHash: hashToken(code),
            createdBy: input.createdBy,
            createdAt: t,
            expiresAt: t + Math.round(hours * 3_600_000),
            maxUses,
            makeAdmin: input.makeAdmin ?? false,
            grantsJson: JSON.stringify(grants),
            maxLibraries,
            maxStorageBytes,
            canUseDrive: input.canUseDrive ?? false,
            maxDriveLibraries: input.maxDriveLibraries ?? null,
            musicRequests: input.musicRequests ?? "off",
            musicRequestsPerDay: input.musicRequestsPerDay ?? null,
            note: input.note?.trim() || null,
          })
          .returning()
          .get();
        return { invite, code };
      });
    },

    /** Public check. Callers must not reveal grants or admin status of the invite. */
    validate(code: string): LookupResult {
      return lookup(code, db);
    },

    /**
     * Atomically: re-check the invite, take one use, create the user (admin if `make_admin`)
     * and apply the grants. Any failure (taken username, invalid name, ...) rolls the whole
     * thing back, including the use count. Hash the password BEFORE calling.
     */
    accept(input: {
      code: string;
      username: string;
      passwordHash: string;
      displayName?: string | null;
    }): { user: User; invite: Invite; grants: InviteGrant[] } {
      return immediate(db, (tx) => {
        const found = lookup(input.code, tx);
        if (found.status === "unknown" || !found.invite) {
          throw new AuthError("invalid_invite", "invite not found");
        }
        if (found.status !== "ok")
          throw new AuthError(STATUS_CODE[found.status], "invite unusable");
        const inv = found.invite;
        const t = now();
        // Guarded increment: cannot exceed max_uses even if the checks above raced.
        const taken = tx
          .update(invitesTable)
          .set({ uses: sql`${invitesTable.uses} + 1` })
          .where(
            sql`${invitesTable.id} = ${inv.id} AND ${invitesTable.uses} < ${invitesTable.maxUses}
              AND ${invitesTable.revokedAt} IS NULL AND ${invitesTable.expiresAt} > ${t}`,
          )
          .run().changes;
        if (taken !== 1) throw new AuthError("invite_used_up", "invite unusable");

        const user = insertUser(tx, t, {
          username: input.username,
          passwordHash: input.passwordHash,
          displayName: input.displayName,
          isAdmin: inv.makeAdmin,
          canUseDrive: inv.makeAdmin ? false : inv.canUseDrive,
          maxDriveLibraries: inv.makeAdmin ? null : inv.maxDriveLibraries,
          musicRequests: inv.makeAdmin ? "off" : inv.musicRequests,
          musicRequestsPerDay: inv.makeAdmin ? null : inv.musicRequestsPerDay,
        });
        if (!inv.makeAdmin && (inv.maxLibraries > 0 || inv.maxStorageBytes > 0)) {
          tx.update(usersTable)
            .set({ maxLibraries: inv.maxLibraries, maxStorageBytes: inv.maxStorageBytes })
            .where(eq(usersTable.id, user.id))
            .run();
          user.maxLibraries = inv.maxLibraries;
          user.maxStorageBytes = inv.maxStorageBytes;
        }
        const grants = parseGrants(inv);
        const existing = new Set(
          tx
            .select({ id: libraries.id })
            .from(libraries)
            .all()
            .map((r) => r.id),
        );
        // A library deleted since the invite was made is skipped rather than failing the signup.
        const applied = grants.filter((g) => existing.has(g.libraryId));
        for (const g of applied) {
          tx.insert(libraryGrants)
            .values({
              libraryId: g.libraryId,
              userId: user.id,
              role: g.role,
              canDownload: g.canDownload,
              canUpload: g.canUpload ?? false,
              grantedBy: inv.createdBy,
              createdAt: t,
            })
            .run();
        }
        return { user, invite: { ...inv, uses: inv.uses + 1 }, grants: applied };
      });
    },

    revoke(id: string): boolean {
      return (
        db
          .update(invitesTable)
          .set({ revokedAt: now() })
          .where(sql`${invitesTable.id} = ${id} AND ${invitesTable.revokedAt} IS NULL`)
          .run().changes > 0
      );
    },

    get(id: string): Invite | undefined {
      return db.select().from(invitesTable).where(eq(invitesTable.id, id)).get();
    },

    /** Newest first, with the computed status. */
    list(): { invite: Invite; status: InviteStatus }[] {
      const t = now();
      return db
        .select()
        .from(invitesTable)
        .orderBy(desc(invitesTable.createdAt))
        .all()
        .map((invite) => ({ invite, status: inviteStatus(invite, t) }));
    },
  };
}

export type InvitesService = ReturnType<typeof createInvites>;
