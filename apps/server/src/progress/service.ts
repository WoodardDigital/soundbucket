import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { type Db, immediate } from "../db/client.js";
import { bookmarks, playHistory, progress } from "../db/schema.js";
import type { Metrics } from "../metrics.js";
import type { UsageEstimator } from "../usage/estimate.js";
import {
  type BookmarkInput,
  decideBookmarkDelete,
  decideBookmarkUpsert,
  decideProgress,
  MAX_LISTENED_MS,
  type ProgressInput,
  type StoredBookmark,
  type StoredProgress,
} from "./lww.js";
import { playSnapshot } from "./play-snapshot.js";

export interface ProgressView {
  targetType: "book" | "episode";
  targetId: string;
  positionMs: number;
  durationMs: number;
  isFinished: boolean;
  finishedAt: number | null;
  clientUpdatedAt: number;
  serverUpdatedAt: number;
}

export interface BookmarkView {
  id: string;
  itemId: string;
  positionMs: number;
  note: string;
  createdAt: number;
  updatedAt: number;
}

export interface BookmarkSyncView extends BookmarkView {
  deletedAt: number | null;
  serverUpdatedAt: number;
}

type ProgressRow = typeof progress.$inferSelect;
type BookmarkRow = typeof bookmarks.$inferSelect;

export const toProgressView = (r: ProgressRow): ProgressView => ({
  targetType: r.targetType,
  targetId: r.targetId,
  positionMs: r.positionMs,
  durationMs: r.durationMs,
  isFinished: r.isFinished,
  finishedAt: r.finishedAt,
  clientUpdatedAt: r.clientUpdatedAt,
  serverUpdatedAt: r.serverUpdatedAt,
});

export const toBookmarkView = (r: Omit<BookmarkRow, "serverUpdatedAt">): BookmarkView => ({
  id: r.id,
  itemId: r.bookItemId,
  positionMs: r.positionMs,
  note: r.note,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

const toBookmarkSyncView = (r: BookmarkRow): BookmarkSyncView => ({
  ...toBookmarkView(r),
  deletedAt: r.deletedAt,
  serverUpdatedAt: r.serverUpdatedAt ?? r.updatedAt,
});

const storedProgress = (r: ProgressRow | undefined): StoredProgress | undefined =>
  r && {
    positionMs: r.positionMs,
    durationMs: r.durationMs,
    isFinished: r.isFinished,
    finishedAt: r.finishedAt,
    clientUpdatedAt: r.clientUpdatedAt,
    serverUpdatedAt: r.serverUpdatedAt,
    deviceId: r.deviceId,
  };

const storedBookmark = (r: BookmarkRow | undefined): StoredBookmark | undefined =>
  r && {
    itemId: r.bookItemId,
    positionMs: r.positionMs,
    note: r.note,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    deletedAt: r.deletedAt,
  };

export interface ProgressWrite extends ProgressInput {
  listenedMs?: number;
  /** `false`: played from an offline copy, so no bandwidth to estimate. Missing means streamed. */
  streamed?: boolean;
}

export function createProgressService(deps: {
  db: Db;
  now: () => number;
  metrics?: Pick<Metrics, "progressWrites">;
  /** Admin bandwidth: estimates direct play from forward progress (absent: not tracked). */
  estimator?: UsageEstimator;
}) {
  const { db, now } = deps;

  const progressRow = (
    tx: Db | Parameters<Parameters<Db["transaction"]>[0]>[0],
    userId: string,
    itemId: string,
    targetType: "book" | "episode" = "book",
  ) =>
    tx
      .select()
      .from(progress)
      .where(
        and(
          eq(progress.userId, userId),
          eq(progress.targetType, targetType),
          eq(progress.targetId, itemId),
        ),
      )
      .get();

  /**
   * One progress write, last write wins. The caller has already checked that the item is visible
   * to the user. Runs in its own IMMEDIATE transaction unless `tx` is given.
   */
  function writeProgress(
    userId: string,
    itemId: string,
    input: ProgressWrite,
    opts: {
      history?: boolean;
      maxAgeMs?: number;
      /** Phase 4: `episode` writes the same model to episode targets (default `book`). */
      targetType?: "book" | "episode";
      tx?: Parameters<Parameters<Db["transaction"]>[0]>[0];
    } = {},
  ): { applied: boolean; progress: ProgressView } {
    const targetType = opts.targetType ?? "book";
    const run = (tx: Parameters<Parameters<Db["transaction"]>[0]>[0]) => {
      const t = now();
      const existing = progressRow(tx, userId, itemId, targetType);
      const decision = decideProgress(storedProgress(existing), input, t, {
        maxAgeMs: opts.maxAgeMs,
      });
      if (decision.applied) {
        const values = { ...decision.row };
        tx.insert(progress)
          .values({ userId, targetType, targetId: itemId, ...values })
          .onConflictDoUpdate({
            target: [progress.userId, progress.targetType, progress.targetId],
            set: values,
          })
          .run();
      }
      const listened = Math.min(Math.round(input.listenedMs ?? 0), MAX_LISTENED_MS);
      if (opts.history !== false && listened > 0) {
        tx.insert(playHistory)
          .values({
            userId,
            targetType,
            targetId: itemId,
            startedAt: Math.max(0, decision.row.clientUpdatedAt - listened),
            listenedMs: listened,
            deviceId: input.deviceId ?? null,
            ...playSnapshot(tx, targetType, itemId),
          })
          .run();
      }
      if (decision.applied) {
        deps.estimator?.progress(
          userId,
          targetType,
          itemId,
          existing,
          decision.row,
          input.streamed,
        );
      }
      deps.metrics?.progressWrites.inc({ result: decision.applied ? "applied" : "stale" });
      return {
        applied: decision.applied,
        progress: {
          targetType,
          targetId: itemId,
          positionMs: decision.row.positionMs,
          durationMs: decision.row.durationMs,
          isFinished: decision.row.isFinished,
          finishedAt: decision.row.finishedAt,
          clientUpdatedAt: decision.row.clientUpdatedAt,
          serverUpdatedAt: decision.row.serverUpdatedAt,
        },
      };
    };
    return opts.tx ? run(opts.tx) : immediate(db, run);
  }

  function writeBookmark(
    userId: string,
    id: string,
    input: BookmarkInput,
    durationMs: number,
    tx?: Parameters<Parameters<Db["transaction"]>[0]>[0],
    opts: { maxAgeMs?: number } = {},
  ): { applied: boolean; bookmark: BookmarkView } {
    const run = (h: Parameters<Parameters<Db["transaction"]>[0]>[0]) => {
      const existing = h
        .select()
        .from(bookmarks)
        .where(and(eq(bookmarks.userId, userId), eq(bookmarks.id, id)))
        .get();
      const d = decideBookmarkUpsert(storedBookmark(existing), input, durationMs, now(), opts);
      if (d.applied) {
        const values = {
          bookItemId: d.row.itemId,
          positionMs: d.row.positionMs,
          note: d.row.note,
          createdAt: d.row.createdAt,
          updatedAt: d.row.updatedAt,
          deletedAt: null,
          serverUpdatedAt: now(),
        };
        h.insert(bookmarks)
          .values({ id, userId, ...values })
          .onConflictDoUpdate({ target: [bookmarks.userId, bookmarks.id], set: values })
          .run();
      }
      return {
        applied: d.applied,
        bookmark: {
          id,
          itemId: d.row.itemId,
          positionMs: d.row.positionMs,
          note: d.row.note,
          createdAt: d.row.createdAt,
          updatedAt: d.row.updatedAt,
        },
      };
    };
    return tx ? run(tx) : immediate(db, run);
  }

  /** Tombstone. Deleting an unknown id changes nothing (`null`). */
  function deleteBookmark(
    userId: string,
    id: string,
    clientUpdatedAt: number,
    tx?: Parameters<Parameters<Db["transaction"]>[0]>[0],
  ): { applied: boolean } | null {
    const run = (h: Parameters<Parameters<Db["transaction"]>[0]>[0]) => {
      const existing = h
        .select()
        .from(bookmarks)
        .where(and(eq(bookmarks.userId, userId), eq(bookmarks.id, id)))
        .get();
      const d = decideBookmarkDelete(storedBookmark(existing), clientUpdatedAt, now());
      if (!d) return null;
      if (d.applied) {
        h.update(bookmarks)
          .set({
            updatedAt: d.row.updatedAt,
            deletedAt: d.row.deletedAt,
            serverUpdatedAt: now(),
          })
          .where(and(eq(bookmarks.userId, userId), eq(bookmarks.id, id)))
          .run();
      }
      return { applied: d.applied };
    };
    return tx ? run(tx) : immediate(db, run);
  }

  /**
   * "Mark as not started": resets the book's progress to the beginning, unfinished. The row is kept as
   * the tombstone of the progress change feed (`GET /api/progress?updatedSince`, `POST /api/sync`): it
   * carries a fresh `clientUpdatedAt`/`serverUpdatedAt`, so every device pulls it and wins over its older
   * local position by the normal last-write-wins rule. Continue listening needs `position_ms > 0`, so
   * the book drops out of it. No progress row: nothing to clear (`false`). Bookmarks and play history stay.
   */
  function clearProgress(userId: string, itemId: string): boolean {
    return immediate(db, (tx) => {
      const existing = progressRow(tx, userId, itemId, "book");
      if (!existing) return false;
      const t = now();
      const stamp = Math.max(t, existing.clientUpdatedAt + 1);
      tx.update(progress)
        .set({
          positionMs: 0,
          isFinished: false,
          finishedAt: null,
          clientUpdatedAt: stamp,
          serverUpdatedAt: Math.max(t, existing.serverUpdatedAt + 1),
          deviceId: null,
        })
        .where(
          and(
            eq(progress.userId, userId),
            eq(progress.targetType, "book"),
            eq(progress.targetId, itemId),
          ),
        )
        .run();
      return true;
    });
  }

  return {
    writeProgress,
    writeBookmark,
    clearProgress,
    deleteBookmark,

    getProgress(
      userId: string,
      itemId: string,
      targetType: "book" | "episode" = "book",
    ): ProgressView | undefined {
      const r = progressRow(db, userId, itemId, targetType);
      return r && toProgressView(r);
    },

    /** Rows for items in `visibleIds`, optionally only those written to the server after `since`. */
    listProgress(userId: string, visibleIds: Set<string> | null, since?: number): ProgressView[] {
      const rows = db
        .select()
        .from(progress)
        .where(
          and(
            eq(progress.userId, userId),
            since !== undefined ? gt(progress.serverUpdatedAt, since) : undefined,
          ),
        )
        .all();
      return rows
        .filter((r) => visibleIds === null || visibleIds.has(r.targetId))
        .map(toProgressView);
    },

    listBookmarks(userId: string, itemId: string): BookmarkView[] {
      return db
        .select()
        .from(bookmarks)
        .where(
          and(
            eq(bookmarks.userId, userId),
            eq(bookmarks.bookItemId, itemId),
            isNull(bookmarks.deletedAt),
          ),
        )
        .orderBy(bookmarks.positionMs, bookmarks.createdAt)
        .all()
        .map(toBookmarkView);
    },

    /**
     * The user's bookmarks across all items, for pull sync. Without `since`: live rows only.
     * With `since`: rows written to the server after it, tombstones included. Filtering to
     * visible items is the caller's job.
     */
    listBookmarksSince(userId: string, since?: number): BookmarkSyncView[] {
      return db
        .select()
        .from(bookmarks)
        .where(
          and(
            eq(bookmarks.userId, userId),
            since !== undefined
              ? gt(sql`coalesce(${bookmarks.serverUpdatedAt}, ${bookmarks.updatedAt})`, since)
              : isNull(bookmarks.deletedAt),
          ),
        )
        .orderBy(bookmarks.serverUpdatedAt, bookmarks.id)
        .all()
        .map(toBookmarkSyncView);
    },

    /** Existing bookmark ids of the user among `ids` (import idempotency helper). */
    bookmarksOnItem(userId: string, itemId: string): BookmarkView[] {
      return db
        .select()
        .from(bookmarks)
        .where(
          and(
            eq(bookmarks.userId, userId),
            eq(bookmarks.bookItemId, itemId),
            isNull(bookmarks.deletedAt),
          ),
        )
        .all()
        .map(toBookmarkView);
    },
  };
}

export type ProgressService = ReturnType<typeof createProgressService>;
