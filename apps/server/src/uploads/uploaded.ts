/** Browse and delete what SoundBucket itself published (PHASE5-SPEC 5a.11). */

import type { UploadedDeleteResponse, UploadedGroup } from "@soundbucket/api";
import { and, eq, type inArray, sql } from "drizzle-orm";
import { type Library, libraries, type User, uploadedObjects, users } from "../db/schema.js";
import { HttpError } from "../http/errors.js";
import { driveOf, type UploadsRuntime } from "./context.js";
import { itemIdFor, READ_ONLY_MESSAGE } from "./sessions.js";

const err = (status: number, code: string, message: string) => new HttpError(status, code, message);

type Row = typeof uploadedObjects.$inferSelect;

export function createUploaded(rt: UploadsRuntime) {
  const { db, now } = rt;

  /** Libraries where the caller may see their own uploads, and where they administer everything. */
  function scope(user: User): { granted: Set<string>; admin: Set<string>; all: boolean } {
    if (user.isAdmin) {
      const all = new Set(rt.auth.libraries.list().map((l) => l.id));
      return { granted: all, admin: all, all: true };
    }
    const granted = new Set<string>();
    const admin = new Set<string>();
    for (const a of rt.auth.libraries.listAccessible(user.id)) {
      granted.add(a.library.id);
      if (a.role === "library_admin") admin.add(a.library.id);
    }
    return { granted, admin, all: false };
  }

  const list = (ids: Set<string>) =>
    ids.size
      ? sql.join(
          [...ids].map((i) => sql`${i}`),
          sql`, `,
        )
      : sql`''`;

  const visibleRow = (user: User, s: ReturnType<typeof scope>, r: Row) =>
    s.admin.has(r.libraryId) || (r.userId === user.id && s.granted.has(r.libraryId));

  return {
    browse(
      user: User,
      q: { libraryId?: string; limit: number; offset: number },
    ): { groups: UploadedGroup[]; total: number } {
      const s = scope(user);
      const lib = q.libraryId ? sql`AND o.library_id = ${q.libraryId}` : sql``;
      const vis = sql`((o.user_id = ${user.id} AND o.library_id IN (${list(s.granted)})) OR o.library_id IN (${list(s.admin)}))`;
      const total =
        db.get<{ n: number }>(
          sql`SELECT COUNT(*) AS n FROM (SELECT 1 FROM uploaded_objects o WHERE o.deleted_at IS NULL AND ${vis} ${lib} GROUP BY o.group_id)`,
        )?.n ?? 0;
      const rows = db.all<{
        group_id: string;
        library_id: string;
        uploaded_at: number;
        files: number;
        bytes: number;
        user_id: string;
        key: string;
      }>(
        sql`SELECT o.group_id, o.library_id, MIN(o.created_at) AS uploaded_at, COUNT(*) AS files,
                   SUM(o.size) AS bytes, o.user_id, MIN(o.key) AS key
            FROM uploaded_objects o WHERE o.deleted_at IS NULL AND ${vis} ${lib}
            GROUP BY o.group_id ORDER BY uploaded_at DESC, o.group_id LIMIT ${q.limit} OFFSET ${q.offset}`,
      );
      const libs = new Map<string, Library>();
      const groups: UploadedGroup[] = [];
      for (const r of rows) {
        let lib2 = libs.get(r.library_id);
        if (!lib2) {
          lib2 = db.select().from(libraries).where(eq(libraries.id, r.library_id)).get();
          if (!lib2) continue;
          libs.set(r.library_id, lib2);
        }
        const rel = r.key.startsWith(lib2.prefix) ? r.key.slice(lib2.prefix.length) : r.key;
        const folder = rel.slice(0, rel.lastIndexOf("/") + 1);
        const isAdmin = s.admin.has(r.library_id);
        const g: UploadedGroup = {
          id: r.group_id,
          libraryId: r.library_id,
          folder,
          title: folder.replace(/\/$/, "").split("/").pop() || folder,
          itemId: itemIdFor(rt, lib2, folder),
          files: r.files,
          bytes: r.bytes,
          uploadedAt: r.uploaded_at,
          canDelete: isAdmin || r.user_id === user.id,
        };
        if (isAdmin) {
          const u = db
            .select({ id: users.id, username: users.username })
            .from(users)
            .where(eq(users.id, r.user_id))
            .get();
          if (u) g.uploader = { id: u.id, name: u.username };
        }
        groups.push(g);
      }
      return { groups, total };
    },

    /** Delete a group (`group`) or one object (`object`). `404` hides unknown and not-yours alike. */
    async remove(user: User, by: "group" | "object", id: string): Promise<UploadedDeleteResponse> {
      // S3 read-only refuses as ever, unless every row is a Drive file (Drive has its own switch).
      if (rt.config.s3.readOnly) {
        const any = db
          .select()
          .from(uploadedObjects)
          .where(by === "group" ? eq(uploadedObjects.groupId, id) : eq(uploadedObjects.id, id))
          .all();
        const stuck = any.some(
          (r) => r.remoteId === null && !rt.isBucketWritable(r.bucket ?? rt.config.s3.bucket),
        );
        if (any.length === 0 || stuck) {
          throw err(409, "storage_read_only", READ_ONLY_MESSAGE);
        }
      }
      const s = scope(user);
      const rows = db
        .select()
        .from(uploadedObjects)
        .where(by === "group" ? eq(uploadedObjects.groupId, id) : eq(uploadedObjects.id, id))
        .all()
        .filter((r) => visibleRow(user, s, r));
      if (rows.length === 0) throw err(404, "not_found", "not found");
      const out: UploadedDeleteResponse = { deleted: 0, failed: [], freedBytes: 0 };
      const touched = new Map<
        string,
        { lib: Library; folders: Set<string>; bytes: number; count: number }
      >();
      for (const r of rows) {
        if (r.deletedAt !== null) continue; // repeating a delete is a no-op
        const lib = db.select().from(libraries).where(eq(libraries.id, r.libraryId)).get();
        if (!lib || !r.key.startsWith(lib.prefix)) {
          out.failed.push({ id: r.id, code: "library_gone" });
          continue;
        }
        try {
          if (lib.storageType === "gdrive") {
            // A Drive file goes to Drive's bin (recoverable), and only a ledger row can get here.
            if (!r.remoteId) throw new Error("ledger row without a Drive id");
            await driveOf(rt).trashLedger(lib, r.remoteId);
          } else {
            await rt.registry.forBucket(lib.bucket ?? rt.config.s3.bucket).delete(r.key);
          }
        } catch (e) {
          rt.logger.warn(
            { err: e instanceof Error ? e.message : String(e) },
            "uploaded delete failed",
          );
          out.failed.push({ id: r.id, code: "storage_error" });
          continue;
        }
        const admin = r.userId !== user.id;
        db.update(uploadedObjects)
          .set({ deletedAt: now(), deletedReason: admin ? "admin" : "user" })
          .where(and(eq(uploadedObjects.id, r.id), sql`${uploadedObjects.deletedAt} IS NULL`))
          .run();
        out.deleted++;
        out.freedBytes += r.size;
        rt.metrics.uploads.deletes.inc();
        const rel = r.key.slice(lib.prefix.length);
        const t = touched.get(lib.id) ?? { lib, folders: new Set<string>(), bytes: 0, count: 0 };
        t.folders.add(rel.slice(0, rel.lastIndexOf("/") + 1));
        t.bytes += r.size;
        t.count++;
        touched.set(lib.id, t);
      }
      for (const t of touched.values()) {
        try {
          rt.scans.startScoped(t.lib, [...t.folders], { trigger: "upload", force: true });
        } catch (e) {
          rt.logger.warn(
            { err: e instanceof Error ? e.message : String(e) },
            "delete scan could not start",
          );
        }
        rt.auth.audit.append({
          action: "upload.delete",
          actorUserId: user.id,
          details: { libraryId: t.lib.id, objects: t.count, bytes: t.bytes },
        });
      }
      return out;
    },

    /** Live ledger rows that outlive a library: who is still charged, for the admin delete warning. */
    leftovers(libraryId: string): { username: string; objects: number; bytes: number }[] {
      return db.all<{ username: string; objects: number; bytes: number }>(
        sql`SELECT u.username AS username, COUNT(*) AS objects, SUM(o.size) AS bytes
            FROM uploaded_objects o JOIN users u ON u.id = o.user_id
            WHERE o.library_id = ${libraryId} AND o.deleted_at IS NULL AND o.counts_toward_quota = 1
            GROUP BY o.user_id`,
      );
    },

    liveCount(userId: string): number {
      return (
        db.get<{ n: number }>(
          sql`SELECT COUNT(*) AS n FROM uploaded_objects WHERE user_id = ${userId} AND deleted_at IS NULL`,
        )?.n ?? 0
      );
    },
  };
}

export type { inArray };
