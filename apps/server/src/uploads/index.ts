import { randomUUID } from "node:crypto";
import type { AdminUploadSession, QuotaView, UploadsAvailability } from "@soundbucket/api";
import { and, eq, inArray, sql } from "drizzle-orm";
import { AuthError } from "../auth/errors.js";
import { validateLibraryName } from "../auth/libraries.js";
import { type BookLayout, type Library, type User, uploads, users } from "../db/schema.js";
import { HttpError } from "../http/errors.js";
import { createCommitter } from "./commit.js";
import { createRuntime, type UploadsContext } from "./context.js";
import { createJanitor } from "./janitor.js";
import { createPurge } from "./purge.js";
import { ownedLibraries, usedBytes } from "./quota.js";
import {
  assertUploadsOn,
  assertUploadsOnFor,
  createSessions,
  READ_ONLY_MESSAGE,
} from "./sessions.js";
import { createUploaded } from "./uploaded.js";

export { CrashError } from "./commit.js";
export type { ScansPort, UploadsContext } from "./context.js";

const err = (status: number, code: string, message: string) => new HttpError(status, code, message);

export function createUploads(ctx: UploadsContext) {
  const rt = createRuntime(ctx);
  const committer = createCommitter(rt);
  const sessions = createSessions(rt, (id) => committer.enqueue(id));
  const uploaded = createUploaded(rt);
  const janitor = createJanitor(rt);
  const purge = createPurge(rt, { retryDelayMs: ctx.purgeRetryDelayMs });
  const { db, config } = rt;
  const cfg = config.uploads;

  rt.metrics.setUploadStats(() => ({
    open: janitor.activeSessions(),
    bytes:
      db.get<{ n: number }>(
        sql`SELECT COALESCE(SUM(size), 0) AS n FROM uploaded_objects WHERE deleted_at IS NULL`,
      )?.n ?? 0,
  }));

  const fresh = (u: User): User => db.select().from(users).where(eq(users.id, u.id)).get() ?? u;
  let lifecycleCache: { at: number; value: AdminLifecycle } | null = null;
  type AdminLifecycle = "rules" | "none" | "unsupported" | "unknown";

  return {
    sessions,
    uploaded,
    janitor,
    committer,
    purge,
    runtime: rt,

    quotaView(user: User): QuotaView {
      const u = fresh(user);
      return {
        maxLibraries: u.isAdmin ? null : u.maxLibraries,
        ownedLibraries: ownedLibraries(db, u.id),
        maxStorageBytes: u.isAdmin ? null : u.maxStorageBytes,
        usedBytes: usedBytes(db, u.id),
        unlimited: u.isAdmin,
      };
    },

    availability(user: User): UploadsAvailability {
      const u = fresh(user);
      const reason = rt.readOnly ? "read_only" : cfg.enabled ? null : "disabled";
      let createReason: UploadsAvailability["createUnavailableReason"] = null;
      if (!rt.isBucketWritable(cfg.userLibraryBucket)) createReason = "read_only";
      else if (!cfg.enabled) createReason = "disabled";
      else if (!cfg.userLibraryPrefix) createReason = "not_configured";
      else if (!u.isAdmin && u.maxLibraries === 0) createReason = "no_allowance";
      else if (!u.isAdmin && ownedLibraries(db, u.id) >= u.maxLibraries)
        createReason = "limit_reached";
      return {
        available: reason === null,
        unavailableReason: reason,
        canCreateLibraries: createReason === null,
        createUnavailableReason: createReason,
        chunkBytes: cfg.chunkBytes,
        maxFileBytes: cfg.maxFileBytes,
        maxFiles: cfg.maxFiles,
      };
    },

    /** Checks done before the rate limiter on `POST /api/libraries` (5a.10 order). */
    assertCanCreateLibraries(): void {
      if (!rt.isBucketWritable(cfg.userLibraryBucket)) {
        throw err(409, "storage_read_only", READ_ONLY_MESSAGE);
      }
      if (!cfg.enabled)
        throw err(409, "uploads_disabled", "Uploads have been turned off by an admin.");
      if (!cfg.userLibraryPrefix) {
        throw err(409, "user_libraries_disabled", "Users cannot create libraries on this server.");
      }
    },

    createLibrary(
      user: User,
      body: { name: string; kind: "book" | "music" | "sermon"; bookLayout?: BookLayout },
    ): Library {
      this.assertCanCreateLibraries();
      const u = fresh(user);
      const name = validateLibraryName(body.name);
      if (!u.isAdmin && u.maxLibraries === 0) {
        throw new AuthError("library_limit", "You may not create libraries.");
      }
      const id = randomUUID();
      const lib = rt.auth.libraries.create({
        name,
        kind: body.kind,
        bookLayout: body.bookLayout,
        prefix: `${cfg.userLibraryPrefix}${u.id}/${id}/`,
        owner: {
          userId: u.id,
          bucket: cfg.userLibraryBucket,
          id,
          maxLibraries: u.isAdmin ? null : u.maxLibraries,
        },
      });
      rt.auth.audit.append({
        action: "library.create",
        actorUserId: u.id,
        details: { libraryId: lib.id, name: lib.name, kind: lib.kind, userOwned: true },
      });
      rt.metrics.uploads.userLibrariesCreated.inc();
      return lib;
    },

    renameLibrary(user: User, libraryId: string, name: string): Library {
      return this.updateLibrary(user, libraryId, { name }).library;
    },

    /** Owner (or admin) edit of a library: its name and, for books, the layout. */
    updateLibrary(
      user: User,
      libraryId: string,
      patch: { name?: string; kind?: "book" | "sermon"; bookLayout?: BookLayout },
    ): { library: Library; layoutChanged: boolean } {
      const lib = rt.auth.libraries.get(libraryId);
      const owner = lib?.ownerUserId === user.id;
      const visible = lib && (user.isAdmin || rt.auth.libraries.getGrant(libraryId, user.id));
      if (!lib || !visible || !(owner || user.isAdmin))
        throw err(404, "not_found", "library not found");
      // Owners may only move a library between book and sermon (both scan with the book scanner);
      // any other kind change is an admin edit.
      if (
        (patch.kind !== undefined || patch.bookLayout !== undefined) &&
        lib.kind !== "book" &&
        lib.kind !== "sermon"
      )
        throw err(400, "invalid_kind", "only audiobook and sermon libraries can change type");
      const updated = rt.auth.libraries.update(libraryId, patch);
      rt.auth.audit.append({
        action: "library.update",
        actorUserId: user.id,
        details: {
          libraryId,
          changes: {
            ...(patch.name !== undefined ? { name: updated.name } : {}),
            ...(patch.bookLayout !== undefined ? { bookLayout: updated.bookLayout } : {}),
            ...(updated.kind !== lib.kind ? { kind: updated.kind } : {}),
          },
        },
      });
      return {
        library: updated,
        layoutChanged: updated.bookLayout !== lib.bookLayout || updated.kind !== lib.kind,
      };
    },

    setAllowances(
      userId: string,
      patch: { maxLibraries?: number; maxStorageBytes?: number },
    ): { before: { maxLibraries: number; maxStorageBytes: number }; user: User } {
      const before = db.select().from(users).where(eq(users.id, userId)).get();
      if (!before) throw new AuthError("user_not_found", "user not found");
      const set: Partial<typeof users.$inferInsert> = { updatedAt: rt.now() };
      if (patch.maxLibraries !== undefined) set.maxLibraries = patch.maxLibraries;
      if (patch.maxStorageBytes !== undefined) set.maxStorageBytes = patch.maxStorageBytes;
      const user = db.update(users).set(set).where(eq(users.id, userId)).returning().get();
      return {
        before: { maxLibraries: before.maxLibraries, maxStorageBytes: before.maxStorageBytes },
        user,
      };
    },

    userUsage(userId: string): { usedBytes: number; ownedLibraries: number } {
      return { usedBytes: usedBytes(db, userId), ownedLibraries: ownedLibraries(db, userId) };
    },

    deleteWarnings(libraryId: string): string[] {
      return uploaded
        .leftovers(libraryId)
        .map(
          (l) =>
            `${l.objects} uploaded objects (${formatBytes(l.bytes)}) stay in the bucket and still count against ${l.username}`,
        );
    },

    async adminList(): Promise<{
      readOnly: boolean;
      enabled: boolean;
      lifecycle: AdminLifecycle;
      uploads: AdminUploadSession[];
    }> {
      const rows = db
        .select()
        .from(uploads)
        .where(inArray(uploads.status, ["open", "completing"]))
        .all();
      const list: AdminUploadSession[] = [];
      for (const r of rows) {
        const v = await sessions.getAny(r.id);
        const u = db.select().from(users).where(eq(users.id, r.userId)).get();
        const l = rt.auth.libraries.get(r.libraryId);
        if (v && u) {
          list.push({ ...v, user: { id: u.id, username: u.username }, libraryName: l?.name ?? "" });
        }
      }
      let lifecycle: AdminLifecycle = "unknown";
      if (lifecycleCache && rt.now() - lifecycleCache.at < 60_000) lifecycle = lifecycleCache.value;
      else {
        try {
          lifecycle = (await rt.registry.media.getLifecycle()).status;
        } catch {
          lifecycle = "unknown";
        }
        lifecycleCache = { at: rt.now(), value: lifecycle };
      }
      return { readOnly: rt.readOnly, enabled: cfg.enabled, lifecycle, uploads: list };
    },

    async adminAbort(actor: User, id: string): Promise<void> {
      const row = db
        .select()
        .from(uploads)
        .where(and(eq(uploads.id, id)))
        .get();
      if (!row) throw err(404, "not_found", "upload not found");
      await sessions.abort(actor, id, { admin: true });
      rt.auth.audit.append({
        action: "upload.abort_admin",
        actorUserId: actor.id,
        targetUserId: row.userId,
        details: { libraryId: row.libraryId },
      });
    },

    /** Re-queue sessions left `completing` (call once at startup). */
    recover(): number {
      purge.recover();
      return committer.recover();
    },
    assertUploadsOn: () => assertUploadsOn(rt),
    /** Read-only and kill switch for the storage of the library a request names (Drive ignores S3 read-only). */
    assertUploadsOnForLibrary(libraryId: unknown): void {
      const lib = typeof libraryId === "string" ? rt.auth.libraries.get(libraryId) : undefined;
      assertUploadsOnFor(rt, lib ?? null);
    },
    assertUploadsOnForUpload(uploadId: string): void {
      const row = db.select().from(uploads).where(eq(uploads.id, uploadId)).get();
      const lib = row ? rt.auth.libraries.get(row.libraryId) : undefined;
      assertUploadsOnFor(rt, lib ?? null);
    },
    /** `uploads: {available, reason}` of a Drive library for the library list; null for S3 libraries. */
    driveUploadState(lib: Library): { available: boolean; reason: string | null } | null {
      if (lib.storageType !== "gdrive" || !rt.driveUploads) return null;
      if (!cfg.enabled) return { available: false, reason: "uploads_disabled" };
      return rt.driveUploads.availability(lib);
    },
    async close(): Promise<void> {
      await committer.idle();
      await purge.idle();
    },
  };
}

export type UploadsService = ReturnType<typeof createUploads>;

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ${units[i]}`;
}
