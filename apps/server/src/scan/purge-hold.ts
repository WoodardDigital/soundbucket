import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { Db, DbOrTx } from "../db/client.js";
import { immediate } from "../db/client.js";
import { appSettings, files } from "../db/schema.js";

/**
 * Purge holds. A scan that marks a large part of a library missing in one run may have seen a bad
 * listing, so the files of that run are kept (hidden, never deleted) until an admin releases or
 * cancels the hold. A batch is identified by the library and the `missing_since` stamp the run gave
 * its files, so no per-file state is needed. Stored as JSON in `app_settings` (no schema change).
 */
export const PURGE_HOLDS_KEY = "scan.purge_holds";

export interface PurgeHoldSettings {
  /** A run holds when it marks more than this share (percent) of the library's files missing... */
  percent: number;
  /** ...and more than this many files. */
  minFiles: number;
}

export const DEFAULT_PURGE_HOLD: PurgeHoldSettings = { percent: 20, minFiles: 50 };

export interface PurgeHold {
  libraryId: string;
  /** The `missing_since` stamp shared by the held files. */
  markedAt: number;
  /** Files still held (shrinks if some come back). */
  count: number;
  /** Files the library had when the run marked them. */
  libraryFiles: number;
}

function read(db: DbOrTx): PurgeHold[] {
  const row = db.select().from(appSettings).where(eq(appSettings.key, PURGE_HOLDS_KEY)).get();
  if (!row) return [];
  try {
    const v = JSON.parse(row.value) as unknown;
    return Array.isArray(v) ? (v as PurgeHold[]) : [];
  } catch {
    return [];
  }
}

function write(db: DbOrTx, holds: PurgeHold[]): void {
  if (holds.length === 0) {
    db.delete(appSettings).where(eq(appSettings.key, PURGE_HOLDS_KEY)).run();
    return;
  }
  const value = JSON.stringify(holds);
  db.insert(appSettings)
    .values({ key: PURGE_HOLDS_KEY, value })
    .onConflictDoUpdate({ target: appSettings.key, set: { value } })
    .run();
}

function heldCount(db: DbOrTx, h: PurgeHold): number {
  return (
    db
      .select({ n: sql<number>`count(*)` })
      .from(files)
      .where(and(eq(files.libraryId, h.libraryId), eq(files.missingSince, h.markedAt)))
      .get()?.n ?? 0
  );
}

/** Holds of one library (all libraries when omitted), with counts refreshed; empty ones are dropped. */
export function listPurgeHolds(db: DbOrTx, libraryId?: string): PurgeHold[] {
  const all = read(db);
  const live: PurgeHold[] = [];
  for (const h of all) {
    const count = heldCount(db, h);
    if (count > 0) live.push({ ...h, count });
  }
  if (live.length !== all.length) write(db, live);
  return libraryId ? live.filter((h) => h.libraryId === libraryId) : live;
}

/** The `missing_since` stamps whose files the purge must leave alone in this library. */
export function heldStamps(db: DbOrTx, libraryId: string): number[] {
  return read(db)
    .filter((h) => h.libraryId === libraryId)
    .map((h) => h.markedAt);
}

/** Whether marking `newlyMarked` of `total` files missing in one run crosses the hold threshold. */
export function crossesHold(
  newlyMarked: number,
  total: number,
  s: PurgeHoldSettings = DEFAULT_PURGE_HOLD,
): boolean {
  return newlyMarked > s.minFiles && total > 0 && (newlyMarked * 100) / total > s.percent;
}

/** Record a hold (inside the scan transaction). */
export function addPurgeHold(tx: DbOrTx, hold: PurgeHold): void {
  const all = read(tx).filter(
    (h) => !(h.libraryId === hold.libraryId && h.markedAt === hold.markedAt),
  );
  write(tx, [...all, hold]);
}

/** Admin: let the held files be purged by the next scan (they are already past the grace period or will be). */
export function releasePurgeHolds(db: Db, libraryId: string): number {
  return immediate(db, (tx) => {
    const mine = listPurgeHolds(tx, libraryId);
    write(
      tx,
      read(tx).filter((h) => h.libraryId !== libraryId),
    );
    return mine.reduce((n, h) => n + h.count, 0);
  });
}

/**
 * Admin: keep the files. Clears the missing flag of the held files and un-hides their items; a
 * later scan marks them again (as a new batch) if they are still absent from the bucket.
 */
export function cancelPurgeHolds(db: Db, libraryId: string): number {
  return immediate(db, (tx) => {
    const mine = listPurgeHolds(tx, libraryId);
    let n = 0;
    for (const h of mine) {
      n += tx
        .update(files)
        .set({ missingSince: null })
        .where(
          and(
            eq(files.libraryId, libraryId),
            isNotNull(files.missingSince),
            eq(files.missingSince, h.markedAt),
          ),
        )
        .run().changes;
    }
    if (n > 0) {
      tx.run(
        sql`UPDATE items SET missing_since = NULL WHERE library_id = ${libraryId} AND missing_since IS NOT NULL AND NOT EXISTS (SELECT 1 FROM book_files bf JOIN files f ON f.id = bf.file_id WHERE bf.item_id = items.id AND f.missing_since IS NOT NULL) AND fingerprint <> ''`,
      );
    }
    write(
      tx,
      read(tx).filter((h) => h.libraryId !== libraryId),
    );
    return n;
  });
}

/**
 * After a run marked `newlyMarked` files missing (stamp `t`): record a hold if that crosses the
 * threshold. Returns the number of files held (0 = none).
 */
export function holdIfLarge(
  tx: DbOrTx,
  libraryId: string,
  newlyMarked: number,
  t: number,
  settings: PurgeHoldSettings = DEFAULT_PURGE_HOLD,
): number {
  if (newlyMarked === 0) return 0;
  const total =
    tx.select({ n: sql<number>`count(*)` }).from(files).where(eq(files.libraryId, libraryId)).get()
      ?.n ?? 0;
  if (!crossesHold(newlyMarked, total, settings)) return 0;
  addPurgeHold(tx, { libraryId, markedAt: t, count: newlyMarked, libraryFiles: total });
  return newlyMarked;
}

/** SQL fragment excluding held batches from a purge (`files.missing_since NOT IN held stamps`). */
export function notHeld(stamps: number[]) {
  if (stamps.length === 0) return sql`1 = 1`;
  return sql`${files.missingSince} NOT IN (${sql.join(
    stamps.map((s) => sql`${s}`),
    sql`, `,
  )})`;
}
