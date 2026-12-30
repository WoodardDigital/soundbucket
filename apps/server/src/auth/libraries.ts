import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { type Db, immediate, type Tx } from "../db/client.js";
import {
  BOOK_LAYOUTS,
  type BookLayout,
  LIBRARY_ROLES,
  type Library,
  type LibraryGrant,
  type LibraryKind,
  type LibraryRole,
  libraries,
  libraryGrants,
  type User,
  users,
} from "../db/schema.js";
import type { Clock } from "./clock.js";
import { AuthError, isUniqueViolation } from "./errors.js";

/** Key prefixes reserved for the server itself (backups etc.): libraries may not live there. */
const RESERVED_PREFIXES = ["_system/"];

/**
 * Delete the rows of a library that carry no foreign key to it, before the library row goes (the
 * `items` and `episodes` subqueries must still see the library). These tables are keyed by a
 * polymorphic or plain id on purpose, so that user data survives a rescan; removing the library is
 * the one time it is dropped with the library. `play_history` is deliberately not purged: its rows
 * carry a snapshot of the media (title, artist, library...) and stay as the member's listening
 * history. FTS tables do not cascade either.
 */
function purgeUnkeyedRows(tx: Tx, libraryId: string): void {
  const itemIds = sql`SELECT id FROM items WHERE library_id = ${libraryId}`;
  const episodeIds = sql`SELECT e.id FROM episodes e JOIN items i ON i.id = e.podcast_item_id WHERE i.library_id = ${libraryId}`;
  const trackIds = sql`SELECT id FROM tracks WHERE library_id = ${libraryId}`;
  tx.run(sql`DELETE FROM progress WHERE target_id IN (${itemIds}) OR target_id IN (${episodeIds})`);
  tx.run(sql`DELETE FROM bookmarks WHERE book_item_id IN (${itemIds})`);
  tx.run(sql`DELETE FROM playlist_tracks WHERE track_id IN (${trackIds})`);
  tx.run(sql`DELETE FROM track_likes WHERE track_id IN (${trackIds})`);
  tx.run(sql`DELETE FROM item_search WHERE library_id = ${libraryId}`);
  tx.run(sql`DELETE FROM music_search WHERE library_id = ${libraryId}`);
  tx.run(sql`DELETE FROM podcast_search WHERE library_id = ${libraryId}`);
}

/**
 * Normalise a bucket key prefix: trimmed, no leading `/`, no empty/`.`/`..` segments, ends with
 * `/`. Throws `invalid_prefix` otherwise.
 */
export function normalizePrefix(raw: string): string {
  const p = raw.trim();
  const fail = (why: string): never => {
    throw new AuthError("invalid_prefix", `invalid prefix: ${why}`);
  };
  if (!p || p === "/") return fail("must not be empty");
  if (p.startsWith("/")) return fail("must not start with '/'");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters on purpose
  if (/[\\\u0000-\u001f]/.test(p)) return fail("contains forbidden characters");
  const withSlash = p.endsWith("/") ? p : `${p}/`;
  const segments = withSlash.slice(0, -1).split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return fail("contains empty or relative segments");
  }
  if (RESERVED_PREFIXES.some((r) => withSlash.startsWith(r))) {
    return fail("is reserved for the server");
  }
  return withSlash;
}

/**
 * Normalise for overlap comparison: no leading `/`, exactly one trailing `/`. The empty string
 * (root of the bucket) stays empty, which is a prefix of everything.
 */
export function overlapForm(raw: string): string {
  const p = raw.replace(/^\/+/, "").replace(/\/+$/, "");
  return p === "" ? "" : `${p}/`;
}

/** Normalised prefixes overlap when one contains the other (or they are equal). */
export function prefixesOverlap(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

/** The owner already has the maximum number of Drive libraries (mapped to `409 drive_limit`). */
export class DriveLimitError extends Error {
  constructor() {
    super("drive library limit reached");
    this.name = "DriveLimitError";
  }
}

const roleRank: Record<LibraryRole, number> = { listener: 1, library_admin: 2 };
export const roleAtLeast = (have: LibraryRole, need: LibraryRole) =>
  roleRank[have] >= roleRank[need];

export function validateLibraryName(raw: string): string {
  const name = raw.trim();
  if (name.length < 1 || name.length > 100) {
    throw new AuthError("invalid_name", "library name must be 1 to 100 characters");
  }
  return name;
}

/** `sermons` is only meaningful on book (or already sermon) input; anything else is a 400. */
export function validateBookLayout(layout: unknown, kind: LibraryKind): BookLayout {
  if (!BOOK_LAYOUTS.includes(layout as BookLayout)) {
    throw new AuthError("invalid_book_layout", "book layout must be 'folders' or 'sermons'");
  }
  if (layout === "sermons" && kind !== "book" && kind !== "sermon") {
    throw new AuthError(
      "invalid_book_layout",
      "the sermons layout is only available for audiobook libraries",
    );
  }
  return layout as BookLayout;
}

/**
 * Sermons are `libraries.kind = 'sermon'`. Already-installed clients (Android 0.3.x admin screens,
 * older web) still send `{ kind: 'book', bookLayout: 'sermons' }`: that is translated here, once,
 * so nothing else ever stores or sees a `sermons` layout. The stored layout is `folders` for every
 * non-book kind.
 */
export function resolveKindLayout(
  kind: LibraryKind,
  layout: unknown,
): { kind: LibraryKind; bookLayout: BookLayout } {
  const l = validateBookLayout(layout ?? "folders", kind);
  if (l === "sermons") return { kind: "sermon", bookLayout: "folders" };
  return { kind, bookLayout: "folders" };
}

export const KIND_IMMUTABLE_MESSAGE =
  "a library's type is set when it is created; to change it, create a new library of the other type";
const kindImmutable = () => new AuthError("kind_immutable", KIND_IMMUTABLE_MESSAGE);

export interface AccessibleLibrary {
  library: Library;
  role: LibraryRole;
  canDownload: boolean;
  /** The *right* to upload (admin, library admin or `can_upload`); quota is a separate gate. */
  canUpload: boolean;
}

/**
 * The library ids a member switched off for their own account: the `hiddenLibraries` list of their
 * stored preferences JSON. Unreadable JSON, or anything that is not a list of strings, hides nothing.
 */
export function parseHiddenLibraries(raw: string | null | undefined): Set<string> {
  if (!raw) return new Set();
  try {
    const stored = JSON.parse(raw) as { hiddenLibraries?: unknown } | null;
    const list = stored?.hiddenLibraries;
    if (!Array.isArray(list)) return new Set();
    return new Set(list.filter((x): x is string => typeof x === "string"));
  } catch {
    return new Set();
  }
}

export interface LibraryBucketRules {
  /** The media bucket name: libraries with a null `bucket` live there. */
  mediaBucket: string;
  /** Prefix reserved in EVERY library bucket (upload staging). */
  stagingPrefix?: string;
  /** Root of user libraries and the bucket it lives in. Admin libraries may not overlap it. */
  userRoot?: { bucket: string; prefix: string };
}

export function createLibraries({
  db,
  now,
  backupPrefix,
  rules,
}: {
  db: Db;
  now: Clock;
  /**
   * Key prefix the backups are written to when that is the media bucket itself (undefined when
   * backups go elsewhere). Libraries may not overlap it, in either direction.
   */
  backupPrefix?: string;
  rules?: LibraryBucketRules;
}) {
  const backupForm = backupPrefix === undefined ? undefined : overlapForm(backupPrefix);
  const effectiveBucket = (b: string | null) => b ?? rules?.mediaBucket ?? "";
  const backupCheck = (prefix: string, bucket: string | null = null) => {
    if (
      backupForm !== undefined &&
      effectiveBucket(bucket) === effectiveBucket(null) &&
      prefixesOverlap(overlapForm(prefix), backupForm)
    ) {
      throw new AuthError(
        "invalid_prefix",
        `invalid prefix: overlaps the backup location (${backupForm || "bucket root"}) in the media bucket`,
      );
    }
  };
  /** Staging is reserved in every bucket; the user root only against non-user libraries. */
  const reservedCheck = (prefix: string, bucket: string | null, userLibrary: boolean) => {
    const form = overlapForm(prefix);
    if (rules?.stagingPrefix && prefixesOverlap(form, overlapForm(rules.stagingPrefix))) {
      throw new AuthError("invalid_prefix", "invalid prefix: overlaps the upload staging area");
    }
    if (
      !userLibrary &&
      rules?.userRoot &&
      effectiveBucket(bucket) === rules.userRoot.bucket &&
      prefixesOverlap(form, overlapForm(rules.userRoot.prefix))
    ) {
      throw new AuthError("invalid_prefix", "invalid prefix: overlaps the user libraries area");
    }
  };
  const overlapCheck = (
    existing: Library[],
    prefix: string,
    exceptId?: string,
    bucket: string | null = null,
  ) => {
    const clash = existing.find(
      (l) =>
        l.id !== exceptId &&
        l.storageType !== "gdrive" &&
        effectiveBucket(l.bucket) === effectiveBucket(bucket) &&
        prefixesOverlap(l.prefix, prefix),
    );
    if (clash) {
      throw new AuthError(
        "prefix_overlap",
        `prefix overlaps library "${clash.name}" (${clash.prefix})`,
      );
    }
  };
  const nameTaken = (err: unknown) => {
    if (isUniqueViolation(err))
      throw new AuthError("name_taken", "a library with this name exists");
    throw err;
  };
  const activeUser = (id: string) =>
    db
      .select({
        isAdmin: users.isAdmin,
        disabledAt: users.disabledAt,
        preferences: users.preferences,
      })
      .from(users)
      .where(eq(users.id, id))
      .get();

  const accessibleOf = (isAdmin: boolean, userId: string): AccessibleLibrary[] => {
    if (isAdmin) {
      return svc.list().map((library) => ({
        library,
        role: "library_admin" as const,
        canDownload: true,
        canUpload: true,
      }));
    }
    return db
      .select({
        library: libraries,
        role: libraryGrants.role,
        canDownload: libraryGrants.canDownload,
        canUpload: libraryGrants.canUpload,
      })
      .from(libraryGrants)
      .innerJoin(libraries, eq(libraries.id, libraryGrants.libraryId))
      .where(eq(libraryGrants.userId, userId))
      .orderBy(asc(libraries.name))
      .all()
      .map((r) => ({ ...r, canUpload: r.canUpload || r.role === "library_admin" }));
  };

  const svc = {
    create(input: {
      name: string;
      kind: LibraryKind;
      prefix: string;
      bookLayout?: BookLayout;
      /** Phase 5: a user-created library (owner, explicit bucket, library_admin grant). */
      owner?: { userId: string; bucket: string; id: string; maxLibraries: number | null };
    }): Library {
      const name = validateLibraryName(input.name);
      const { kind, bookLayout } = resolveKindLayout(input.kind, input.bookLayout);
      const prefix = normalizePrefix(input.prefix);
      const bucket = input.owner?.bucket ?? null;
      backupCheck(prefix, bucket);
      reservedCheck(prefix, bucket, input.owner !== undefined);
      return immediate(db, (tx) => {
        overlapCheck(tx.select().from(libraries).all(), prefix, undefined, bucket);
        const t = now();
        if (input.owner && input.owner.maxLibraries !== null) {
          // The limit is checked inside the same transaction that inserts, so two concurrent
          // creates cannot both pass.
          const owned =
            tx.get<{ n: number }>(
              sql`SELECT COUNT(*) AS n FROM libraries WHERE owner_user_id = ${input.owner.userId} AND storage_type = 's3'`,
            )?.n ?? 0;
          if (owned >= input.owner.maxLibraries) {
            throw new AuthError("library_limit", "library limit reached");
          }
        }
        try {
          const lib = tx
            .insert(libraries)
            .values({
              id: input.owner?.id ?? randomUUID(),
              name,
              kind,
              prefix,
              bookLayout,
              bucket,
              ownerUserId: input.owner?.userId ?? null,
              createdAt: t,
              updatedAt: t,
            })
            .returning()
            .get();
          if (input.owner) {
            tx.insert(libraryGrants)
              .values({
                libraryId: lib.id,
                userId: input.owner.userId,
                role: "library_admin",
                canDownload: true,
                canUpload: true,
                grantedBy: null,
                createdAt: t,
              })
              .run();
          }
          return lib;
        } catch (err) {
          return nameTaken(err);
        }
      });
    },

    ownedCount(userId: string): number {
      return (
        db.get<{ n: number }>(
          sql`SELECT COUNT(*) AS n FROM libraries WHERE owner_user_id = ${userId} AND storage_type = 's3'`,
        )?.n ?? 0
      );
    },

    /**
     * Phase 6: a library on the owner's Google Drive. No bucket, no S3 prefix overlap rules (the prefix
     * is virtual and never sent anywhere), no `max_libraries`; the Drive cap is checked in the same
     * transaction that inserts. The owner becomes `library_admin`.
     */
    createDrive(input: {
      name: string;
      kind: "book" | "music" | "podcast" | "sermon";
      bookLayout?: BookLayout;
      ownerUserId: string;
      credentialId: string;
      /** Cap on owned Drive libraries; null = none (admins). */
      maxDriveLibraries: number | null;
      storageConfigJson: string;
    }): Library {
      const name = validateLibraryName(input.name);
      const { kind, bookLayout } = resolveKindLayout(input.kind, input.bookLayout);
      return immediate(db, (tx) => {
        if (input.maxDriveLibraries !== null) {
          const owned =
            tx.get<{ n: number }>(
              sql`SELECT COUNT(*) AS n FROM libraries WHERE owner_user_id = ${input.ownerUserId} AND storage_type = 'gdrive'`,
            )?.n ?? 0;
          if (owned >= input.maxDriveLibraries) throw new DriveLimitError();
        }
        const t = now();
        const id = randomUUID();
        try {
          const lib = tx
            .insert(libraries)
            .values({
              id,
              name,
              kind,
              prefix: `drive/${id}/`,
              bookLayout,
              bucket: null,
              ownerUserId: input.ownerUserId,
              storageType: "gdrive",
              credentialId: input.credentialId,
              storageConfigJson: input.storageConfigJson,
              createdAt: t,
              updatedAt: t,
            })
            .returning()
            .get();
          tx.insert(libraryGrants)
            .values({
              libraryId: id,
              userId: input.ownerUserId,
              role: "library_admin",
              canDownload: true,
              canUpload: true,
              grantedBy: null,
              createdAt: t,
            })
            .run();
          return lib;
        } catch (err) {
          return nameTaken(err);
        }
      });
    },

    get(id: string): Library | undefined {
      return db.select().from(libraries).where(eq(libraries.id, id)).get();
    },

    list(): Library[] {
      return db.select().from(libraries).orderBy(asc(libraries.name)).all();
    },

    update(
      id: string,
      patch: { name?: string; kind?: LibraryKind; prefix?: string; bookLayout?: BookLayout },
    ): Library {
      return immediate(db, (tx) => {
        const current = tx.select().from(libraries).where(eq(libraries.id, id)).get();
        if (!current) {
          throw new AuthError("library_not_found", "library not found");
        }
        const set: Partial<typeof libraries.$inferInsert> = { updatedAt: now() };
        if (patch.name !== undefined) set.name = validateLibraryName(patch.name);
        // A podcast library with shows or preserved episode files keeps its prefix: the recorded
        // keys would leave it.
        const guard = () => {
          if (current.kind !== "podcast") return;
          const inUse = tx.get<{ n: number }>(sql`
            SELECT (
              (SELECT COUNT(*) FROM items i JOIN podcasts p ON p.item_id = i.id WHERE i.library_id = ${id})
              + (SELECT COUNT(*) FROM files f WHERE f.library_id = ${id}
                  AND EXISTS (SELECT 1 FROM episodes e WHERE e.file_id = f.id))
            ) AS n`);
          if ((inUse?.n ?? 0) > 0) {
            throw new AuthError(
              "library_in_use",
              "a podcast library with shows or preserved episodes cannot change its prefix",
            );
          }
        };
        // A library's type is fixed when it is created. Legacy clients toggled sermons through
        // `bookLayout` alone (`sermons` on a book library, `folders` on a sermon library): refused
        // the same way. Naming the current type (or the layout that matches it) is a no-op.
        // With `kind` given, the pair resolves as on create (`book` + `sermons` is `sermon`), so a
        // client echoing a library's own `{kind, bookLayout}` is a no-op.
        if (patch.kind !== undefined) {
          if (resolveKindLayout(patch.kind, patch.bookLayout).kind !== current.kind)
            throw kindImmutable();
        } else if (patch.bookLayout !== undefined) {
          const l = validateBookLayout(patch.bookLayout, current.kind);
          if ((l === "sermons") !== (current.kind === "sermon")) throw kindImmutable();
        }
        if (patch.prefix !== undefined) {
          const prefix = normalizePrefix(patch.prefix);
          if (prefix !== current.prefix) guard();
          backupCheck(prefix, current.bucket);
          reservedCheck(prefix, current.bucket, current.ownerUserId !== null);
          overlapCheck(
            tx.select().from(libraries).where(ne(libraries.id, id)).all(),
            prefix,
            id,
            current.bucket,
          );
          set.prefix = prefix;
        }
        // The layout column is only meaningful for books and always `folders` now.
        if (current.bookLayout !== "folders") set.bookLayout = "folders";
        try {
          return tx.update(libraries).set(set).where(eq(libraries.id, id)).returning().get();
        } catch (err) {
          return nameTaken(err);
        }
      });
    },

    /**
     * Remove a library from SoundBucket. Bucket objects are never read or written here. Foreign-key
     * cascades remove files, items (with their books, chapters, podcasts, episodes and follows),
     * tracks, scan runs and grants. Libraries an admin created (no owner) also lose the rows that
     * have no foreign key (progress, bookmarks, track likes, playlist entries) and their search
     * index rows. Play history is never removed: it keeps its own snapshot of the media. Owned
     * libraries keep their existing behaviour. At run time `startApp` wraps this to take a local
     * snapshot before an admin library goes (`guardLibraryDelete`).
     */
    delete(id: string): boolean {
      return immediate(db, (tx) => {
        const lib = tx
          .select({ owner: libraries.ownerUserId })
          .from(libraries)
          .where(eq(libraries.id, id))
          .get();
        if (!lib) return false;
        if (lib.owner === null) purgeUnkeyedRows(tx, id);
        return tx.delete(libraries).where(eq(libraries.id, id)).run().changes > 0;
      });
    },

    // --- grants -----------------------------------------------------------------------------

    /** Insert or replace the grant of `userId` on `libraryId`. */
    setGrant(input: {
      libraryId: string;
      userId: string;
      role: LibraryRole;
      canDownload?: boolean;
      canUpload?: boolean;
      grantedBy?: string | null;
    }): LibraryGrant {
      if (!LIBRARY_ROLES.includes(input.role)) throw new AuthError("invalid_role", "invalid role");
      return immediate(db, (tx) => {
        if (!tx.select().from(libraries).where(eq(libraries.id, input.libraryId)).get()) {
          throw new AuthError("library_not_found", "library not found");
        }
        if (!tx.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).get()) {
          throw new AuthError("user_not_found", "user not found");
        }
        const row = {
          libraryId: input.libraryId,
          userId: input.userId,
          role: input.role,
          canDownload: input.canDownload ?? true,
          canUpload: input.canUpload ?? false,
          grantedBy: input.grantedBy ?? null,
          createdAt: now(),
        };
        return tx
          .insert(libraryGrants)
          .values(row)
          .onConflictDoUpdate({
            target: [libraryGrants.libraryId, libraryGrants.userId],
            set: {
              role: row.role,
              canDownload: row.canDownload,
              canUpload: row.canUpload,
              grantedBy: row.grantedBy,
            },
          })
          .returning()
          .get();
      });
    },

    removeGrant(libraryId: string, userId: string): boolean {
      return (
        db
          .delete(libraryGrants)
          .where(and(eq(libraryGrants.libraryId, libraryId), eq(libraryGrants.userId, userId)))
          .run().changes > 0
      );
    },

    getGrant(libraryId: string, userId: string): LibraryGrant | undefined {
      return db
        .select()
        .from(libraryGrants)
        .where(and(eq(libraryGrants.libraryId, libraryId), eq(libraryGrants.userId, userId)))
        .get();
    },

    listGrants(libraryId: string): LibraryGrant[] {
      return db.select().from(libraryGrants).where(eq(libraryGrants.libraryId, libraryId)).all();
    },

    // --- authorization ----------------------------------------------------------------------

    /**
     * Libraries the user has a RIGHT to: all for an active server admin, else granted ones. This is
     * for management (settings, uploads, Drive, scans, admin pages) and for validating what a member
     * may hide. Listening views use `listVisible`, which also drops the libraries the member hid.
     */
    listAccessible(userId: string): AccessibleLibrary[] {
      const u = activeUser(userId);
      if (!u || u.disabledAt !== null) return [];
      return accessibleOf(u.isAdmin, userId);
    },

    /**
     * `listAccessible` minus the libraries this member switched off for their own account (the
     * stored `hiddenLibraries` preference). Every listening view and playback by id uses this.
     */
    listVisible(userId: string): AccessibleLibrary[] {
      const u = activeUser(userId);
      if (!u || u.disabledAt !== null) return [];
      const hidden = parseHiddenLibraries(u.preferences);
      const all = accessibleOf(u.isAdmin, userId);
      return hidden.size === 0 ? all : all.filter((a) => !hidden.has(a.library.id));
    },

    visibleLibraryIds(userId: string): string[] {
      return svc.listVisible(userId).map((a) => a.library.id);
    },

    /** Whether the member's own `hiddenLibraries` preference (read off the row in hand) hides it. */
    isHiddenFor(user: Pick<User, "preferences">, libraryId: string): boolean {
      return parseHiddenLibraries(user.preferences).has(libraryId);
    },

    /**
     * `roleForUser` for listening: null when there is no right to the library OR the member hid it
     * (callers answer 404 either way).
     */
    visibleRoleForUser(
      user: Pick<User, "id" | "isAdmin" | "disabledAt" | "preferences">,
      libraryId: string,
    ): LibraryRole | null {
      if (svc.isHiddenFor(user, libraryId)) return null;
      return svc.roleForUser(user, libraryId);
    },

    /** `hasRole(…, "listener")` for listening: false when that member hid the library. */
    canListen(userId: string, libraryId: string): boolean {
      const u = activeUser(userId);
      if (!u || u.disabledAt !== null) return false;
      if (parseHiddenLibraries(u.preferences).has(libraryId)) return false;
      return svc.roleForUser({ id: userId, ...u }, libraryId) !== null;
    },

    accessibleLibraryIds(userId: string): string[] {
      return svc.listAccessible(userId).map((a) => a.library.id);
    },

    /** Effective role: server admins are `library_admin` everywhere; null when no access. */
    roleFor(userId: string, libraryId: string): LibraryRole | null {
      const u = activeUser(userId);
      if (!u || u.disabledAt !== null) return null;
      if (u.isAdmin) return svc.get(libraryId) ? "library_admin" : null;
      return svc.getGrant(libraryId, userId)?.role ?? null;
    },

    /**
     * `roleFor` for a user row already in hand (the request's session user, loaded this request):
     * one query instead of reading the user again.
     */
    roleForUser(
      user: Pick<User, "id" | "isAdmin" | "disabledAt">,
      libraryId: string,
    ): LibraryRole | null {
      if (user.disabledAt !== null) return null;
      if (user.isAdmin) return svc.get(libraryId) ? "library_admin" : null;
      return svc.getGrant(libraryId, user.id)?.role ?? null;
    },

    hasRole(userId: string, libraryId: string, min: LibraryRole): boolean {
      const role = svc.roleFor(userId, libraryId);
      return role !== null && roleAtLeast(role, min);
    },

    /** Existing library ids among `ids` (grant validation). */
    existingIds(ids: string[]): Set<string> {
      if (ids.length === 0) return new Set();
      return new Set(
        db
          .select({ id: libraries.id })
          .from(libraries)
          .where(inArray(libraries.id, ids))
          .all()
          .map((r) => r.id),
      );
    },
  };
  return svc;
}

export type LibrariesService = ReturnType<typeof createLibraries>;
