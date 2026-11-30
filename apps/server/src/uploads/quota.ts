import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";

/** Anything `Db` or a drizzle transaction offers: just `.get`. */
type Reader = Pick<Db, "get">;

/** Bytes of uploads SoundBucket published for the user and still has (live ledger rows). */
export function uploadedBytes(db: Reader, userId: string): number {
  return (
    db.get<{ n: number }>(
      sql`SELECT COALESCE(SUM(size), 0) AS n FROM uploaded_objects
          WHERE user_id = ${userId} AND deleted_at IS NULL AND counts_toward_quota = 1`,
    )?.n ?? 0
  );
}

/**
 * Bytes of preserved podcast episodes of the feeds this user added (copies that still have a files
 * row). Copies in a Google Drive podcast library use the owner's Google storage, not this server's
 * allowance, so they are not counted here (DRIVE-PODCASTS-SPEC P2).
 */
export function podcastBytes(db: Reader, userId: string): number {
  return (
    db.get<{ n: number }>(
      sql`SELECT COALESCE(SUM(f.size), 0) AS n FROM podcasts p
          JOIN episodes e ON e.podcast_item_id = p.item_id
          JOIN files f ON f.id = e.file_id
          JOIN libraries l ON l.id = f.library_id
          WHERE p.added_by = ${userId} AND l.storage_type != 'gdrive'`,
    )?.n ?? 0
  );
}

/** "Storage used": uploads plus the preserved episodes of feeds the user added. */
export function usedBytes(db: Reader, userId: string): number {
  return uploadedBytes(db, userId) + podcastBytes(db, userId);
}

/** Why a user cannot store more right now (admins never hit these). */
export type StorageBlock = "no_allowance" | "full";

/** Allowance state for preserve decisions: `null` reason means there is room for something. */
export function storageState(
  db: Reader,
  user: { id: string; isAdmin: boolean; maxStorageBytes: number },
): { unlimited: boolean; usedBytes: number; maxBytes: number; block: StorageBlock | null } {
  if (user.isAdmin) return { unlimited: true, usedBytes: 0, maxBytes: 0, block: null };
  const used = usedBytes(db, user.id);
  const block: StorageBlock | null =
    user.maxStorageBytes <= 0 ? "no_allowance" : used >= user.maxStorageBytes ? "full" : null;
  return { unlimited: false, usedBytes: used, maxBytes: user.maxStorageBytes, block };
}

/** Declared bytes of files still in flight in sessions that are open or completing. */
export function reservedBytes(db: Reader, userId: string): number {
  return (
    db.get<{ n: number }>(
      sql`SELECT COALESCE(SUM(f.size), 0) AS n FROM upload_files f
          JOIN uploads u ON u.id = f.upload_id
          JOIN libraries l ON l.id = u.library_id
          WHERE u.user_id = ${userId} AND u.status IN ('open', 'completing')
            AND l.storage_type = 's3'
            AND f.status IN ('pending', 'uploading', 'uploaded', 'verifying')`,
    )?.n ?? 0
  );
}

/** S3 libraries the user created (Drive libraries have their own cap and never use `max_libraries`). */
export function ownedLibraries(db: Reader, userId: string): number {
  return (
    db.get<{ n: number }>(
      sql`SELECT COUNT(*) AS n FROM libraries WHERE owner_user_id = ${userId} AND storage_type = 's3'`,
    )?.n ?? 0
  );
}

export interface QuotaDecision {
  ok: boolean;
  maxBytes: number;
  usedBytes: number;
  reservedBytes: number;
  requestedBytes: number;
}

/**
 * Session-start gate: `used + reserved + requested <= max`. Admins skip it. A zero allowance always
 * fails (uploading needs the right AND room).
 */
export function checkStart(
  db: Reader,
  user: { id: string; isAdmin: boolean; maxStorageBytes: number },
  requestedBytes: number,
): QuotaDecision {
  const used = usedBytes(db, user.id);
  const reserved = reservedBytes(db, user.id);
  const ok = user.isAdmin || used + reserved + requestedBytes <= user.maxStorageBytes;
  return {
    ok,
    maxBytes: user.maxStorageBytes,
    usedBytes: used,
    reservedBytes: reserved,
    requestedBytes,
  };
}

/**
 * Commit gate (per file, actual size): `used + actual <= max`. Reservations are deliberately not
 * counted: the file being committed is itself part of the reservation.
 */
export function checkCommit(
  db: Reader,
  user: { id: string; isAdmin: boolean; maxStorageBytes: number },
  actualBytes: number,
): boolean {
  return user.isAdmin || usedBytes(db, user.id) + actualBytes <= user.maxStorageBytes;
}
