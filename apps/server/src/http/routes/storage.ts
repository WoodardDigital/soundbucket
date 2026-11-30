import { sql } from "drizzle-orm";
import { requireUser } from "../../auth/authorize.js";
import type { Db } from "../../db/client.js";
import { usedBytes } from "../../uploads/quota.js";
import type { HttpContext } from "../context.js";
import type { MediaHttpDeps } from "../media.js";
import type { HttpApp } from "../session.js";

/**
 * `GET /api/storage/summary`: how large each library the caller can reach is, from the DB (the
 * `files` table), never from a bucket listing. One GROUP BY over `files_library_missing_idx`.
 * Each library says where it lives (`s3` or `gdrive`); admins also get the total split that way.
 */
export function storageRoutes(app: HttpApp, h: HttpContext, db: Db, m?: MediaHttpDeps): void {
  app.get("/api/storage/summary", async (req) => {
    const { user } = requireUser(req);
    const accessible = h.svc.libraries.listAccessible(user.id);
    const ids = accessible.map((a) => a.library.id);
    const rows = db.all<{ library_id: string; storage_type: string; n: number }>(
      sql`SELECT f.library_id, l.storage_type, COALESCE(SUM(f.size), 0) AS n
          FROM files f JOIN libraries l ON l.id = f.library_id
          WHERE f.missing_since IS NULL GROUP BY f.library_id`,
    );
    const sizes = new Map(rows.map((r) => [r.library_id, r.n]));
    const bookCounts = m?.items.itemCounts(ids);
    const albumCounts = m?.music.albumCounts(ids);
    const podcastCounts = m?.podcasts?.queries.podcastCounts(ids);
    const libraries = accessible.map((a) => ({
      id: a.library.id,
      name: a.library.name,
      kind: a.library.kind,
      bytes: sizes.get(a.library.id) ?? 0,
      storage: a.library.storageType,
      itemCount:
        bookCounts?.get(a.library.id) ??
        albumCounts?.get(a.library.id) ??
        podcastCounts?.get(a.library.id) ??
        0,
    }));
    return {
      libraries,
      allowance: user.isAdmin
        ? null
        : { usedBytes: usedBytes(db, user.id), maxBytes: user.maxStorageBytes },
      // Admins only: everything SoundBucket knows about, across all libraries.
      ...(user.isAdmin
        ? {
            totalBytes: rows.reduce((t, r) => t + r.n, 0),
            totalsByStorage: {
              s3: rows.filter((r) => r.storage_type !== "gdrive").reduce((t, r) => t + r.n, 0),
              gdrive: rows.filter((r) => r.storage_type === "gdrive").reduce((t, r) => t + r.n, 0),
            },
          }
        : {}),
    };
  });
}
