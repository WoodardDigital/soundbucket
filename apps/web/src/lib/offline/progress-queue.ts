/**
 * Offline queue for progress and bookmark writes. Every write lands here first (IndexedDB), latest
 * write per item/bookmark, then `sync.ts` flushes it with POST /api/sync. Pure merge/result logic is
 * exported separately so it can be tested without a database.
 *
 * Every entry carries the account that recorded it (`userId`). A flush reads only the signed-in
 * account's entries, so after a sign-out another account never sends them; they wait for their owner.
 */
import type { Bookmark, ProgressRow, SyncRequest, SyncResponse } from "@soundbucket/api";
import {
  type BookmarkQueueEntry,
  getDb,
  type PlayQueueEntry,
  type ProgressQueueEntry,
  UNKNOWN_OWNER,
} from "./idb";

export const MAX_LISTENED_MS = 6 * 3600_000;
export const BATCH_LIMIT = 200;

/**
 * Coalesce two progress writes for one item. The newer `clientUpdatedAt` wins; unsent `listenedMs`
 * is summed (capped at 6 h, the server's cap) so no listening time is lost to coalescing.
 */
export function mergeProgress(
  existing: ProgressQueueEntry | undefined,
  incoming: ProgressQueueEntry,
): ProgressQueueEntry {
  if (!existing) return incoming;
  const listened = Math.min(
    MAX_LISTENED_MS,
    (existing.body.listenedMs ?? 0) + (incoming.body.listenedMs ?? 0),
  );
  const newer =
    incoming.body.clientUpdatedAt >= existing.body.clientUpdatedAt ? incoming : existing;
  // Offline only when every merged write was offline: any streamed time keeps the flag true.
  const offline = existing.body.streamed === false && incoming.body.streamed === false;
  const { streamed: _s, ...rest } = newer.body;
  return {
    userId: newer.userId,
    itemId: newer.itemId,
    ...(newer.targetType ? { targetType: newer.targetType } : {}),
    body: {
      ...rest,
      ...(listened > 0 ? { listenedMs: listened } : {}),
      ...(offline
        ? { streamed: false }
        : existing.body.streamed !== undefined || incoming.body.streamed !== undefined
          ? { streamed: true }
          : {}),
    },
  };
}

/** Entries written before phase 4 have no `targetType`: they are books. */
export function entryTargetType(e: { targetType?: "book" | "episode" }): "book" | "episode" {
  return e.targetType ?? "book";
}

/** Latest op per bookmark id wins (by clientUpdatedAt; ties go to the incoming entry). */
export function mergeBookmark(
  existing: BookmarkQueueEntry | undefined,
  incoming: BookmarkQueueEntry,
): BookmarkQueueEntry {
  if (!existing) return incoming;
  return incoming.clientUpdatedAt >= existing.clientUpdatedAt ? incoming : existing;
}

export async function queueProgress(entry: ProgressQueueEntry): Promise<void> {
  const db = await getDb();
  const tx = db.transaction("progressQueue", "readwrite");
  const existing = await tx.store.get([entry.userId, entry.itemId]);
  await tx.store.put(mergeProgress(existing, entry));
  await tx.done;
}

export async function queueBookmark(entry: BookmarkQueueEntry): Promise<void> {
  const db = await getDb();
  const tx = db.transaction("bookmarkQueue", "readwrite");
  const existing = await tx.store.get(entry.id);
  await tx.store.put(mergeBookmark(existing, entry));
  await tx.done;
}

export interface QueueSnapshot {
  progress: ProgressQueueEntry[];
  bookmarks: BookmarkQueueEntry[];
  /** Music play history entries (3b.8). Absent means none. */
  plays?: PlayQueueEntry[];
}

/** Queue one music play. `clientId` is the key, so a replay overwrites itself. */
export async function queuePlay(entry: PlayQueueEntry): Promise<void> {
  await (await getDb()).put("playQueue", entry);
}

/** Up to one batch of the given account's queued entries (nothing for no account). */
export async function snapshotQueue(userId: string | null): Promise<QueueSnapshot> {
  if (!userId) return { progress: [], bookmarks: [], plays: [] };
  const db = await getDb();
  const [progress, bookmarks, plays] = await Promise.all([
    db.getAllFromIndex("progressQueue", "byUser", userId, BATCH_LIMIT),
    db.getAllFromIndex("bookmarkQueue", "byUser", userId, BATCH_LIMIT),
    db.getAllFromIndex("playQueue", "byUser", userId, BATCH_LIMIT),
  ]);
  return { progress, bookmarks, plays };
}

export async function queueSize(userId: string): Promise<number> {
  const db = await getDb();
  return (
    (await db.countFromIndex("progressQueue", "byUser", userId)) +
    (await db.countFromIndex("bookmarkQueue", "byUser", userId)) +
    (await db.countFromIndex("playQueue", "byUser", userId))
  );
}

/** Entries from before the owner was recorded that no account could be matched to (kept, never sent). */
export async function unmatchedQueueCount(): Promise<number> {
  return queueSize(UNKNOWN_OWNER);
}

/**
 * Give entries queued before version 4 (owner `UNKNOWN_OWNER`) to the account that signs in, but only
 * when that is safe: they were recorded by someone who used this browser before the upgrade, and
 * with no last user on record we cannot tell who. If exactly one account has ever signed in here
 * since the upgrade, it is the only one that can have been using it, so the entries are theirs. As
 * soon as a second account has signed in the doubt is real: the entries stay unsent (never under an
 * account that may not have recorded them) and `unmatchedQueueCount` reports them. Returns how many
 * entries were adopted.
 */
export async function adoptLegacyQueue(userId: string): Promise<number> {
  const db = await getDb();
  const tx = db.transaction(["meta", "progressQueue", "bookmarkQueue", "playQueue"], "readwrite");
  const row = await tx.objectStore("meta").get("queueAccounts");
  const known = Array.isArray(row?.value) ? (row.value as string[]) : [];
  const accounts = known.includes(userId) ? known : [...known, userId];
  if (accounts !== known)
    await tx.objectStore("meta").put({ key: "queueAccounts", value: accounts });
  let adopted = 0;
  const legacyProgress = await tx
    .objectStore("progressQueue")
    .index("byUser")
    .getAll(UNKNOWN_OWNER);
  const legacyBookmarks = await tx
    .objectStore("bookmarkQueue")
    .index("byUser")
    .getAll(UNKNOWN_OWNER);
  const legacyPlays = await tx.objectStore("playQueue").index("byUser").getAll(UNKNOWN_OWNER);
  const total = legacyProgress.length + legacyBookmarks.length + legacyPlays.length;
  if (total > 0 && accounts.length === 1) {
    const pq = tx.objectStore("progressQueue");
    for (const e of legacyProgress) {
      await pq.delete([UNKNOWN_OWNER, e.itemId]);
      const mine = await pq.get([userId, e.itemId]);
      await pq.put(mergeProgress(mine, { ...e, userId }));
    }
    for (const e of legacyBookmarks) await tx.objectStore("bookmarkQueue").put({ ...e, userId });
    for (const e of legacyPlays) await tx.objectStore("playQueue").put({ ...e, userId });
    adopted = total;
  } else if (total > 0) {
    console.warn(`${total} offline changes could not be matched to an account and stay unsent`);
  }
  await tx.done;
  return adopted;
}

export async function getQueuedProgress(
  userId: string,
  itemId: string,
): Promise<ProgressQueueEntry | undefined> {
  return (await getDb()).get("progressQueue", [userId, itemId]);
}

export async function listQueuedBookmarks(userId: string): Promise<BookmarkQueueEntry[]> {
  return (await getDb()).getAllFromIndex("bookmarkQueue", "byUser", userId);
}

/** True when the snapshot holds nothing to send. */
export function snapshotEmpty(snap: QueueSnapshot): boolean {
  return snap.progress.length === 0 && snap.bookmarks.length === 0 && !snap.plays?.length;
}

export function toSyncRequest(snap: QueueSnapshot): SyncRequest {
  return {
    // the owner is local bookkeeping, not part of the request
    plays: (snap.plays ?? []).map(({ userId: _u, ...play }) => play),
    progress: snap.progress.map((e) => ({
      itemId: e.itemId,
      targetType: entryTargetType(e),
      ...e.body,
    })),
    bookmarks: snap.bookmarks.map((e) =>
      e.op === "upsert"
        ? { op: "upsert" as const, id: e.id, ...e.body }
        : { op: "delete" as const, id: e.id, clientUpdatedAt: e.body.clientUpdatedAt },
    ),
  };
}

/** Per-entry error codes that can never succeed on retry: drop the entry. */
const PERMANENT = new Set([
  "not_found",
  "timestamp_too_old",
  "invalid_duration",
  "invalid_request",
]);

export interface SyncOutcome {
  /** Progress item ids to remove from the queue. */
  doneProgress: string[];
  doneBookmarks: string[];
  /** Play queue client ids to remove (recorded true or false, or dropped). */
  donePlays?: string[];
  /** Winning progress rows from the server (also for `applied=false`), to merge into local state. */
  progressRows: ProgressRow[];
  bookmarkRows: Bookmark[];
  /** Dropped entries (gone items), for logging. */
  dropped: string[];
}

/** Decide which queue entries a /api/sync response settles. */
export function interpretSyncResponse(sent: QueueSnapshot, res: SyncResponse): SyncOutcome {
  const out: SyncOutcome = {
    doneProgress: [],
    doneBookmarks: [],
    progressRows: [],
    bookmarkRows: [],
    dropped: [],
  };
  // Results are matched by (targetType, itemId); the queue itself is keyed by itemId (uuids never collide).
  const sentProgress = new Set(sent.progress.map((e) => `${entryTargetType(e)}:${e.itemId}`));
  for (const r of res.progress) {
    if (!sentProgress.has(`${r.targetType ?? "book"}:${r.itemId}`)) continue;
    if (r.error) {
      if (PERMANENT.has(r.error.code)) {
        out.doneProgress.push(r.itemId);
        out.dropped.push(`progress:${r.itemId}:${r.error.code}`);
      }
      continue; // transient: keep and retry
    }
    // applied or not, the server decided: the entry is settled.
    out.doneProgress.push(r.itemId);
    if (r.progress) out.progressRows.push(r.progress);
  }
  const sentPlays = new Set((sent.plays ?? []).map((e) => e.clientId));
  const donePlays: string[] = [];
  for (const r of res.plays ?? []) {
    if (!sentPlays.has(r.clientId)) continue;
    if (r.error) {
      // not_found (the track is gone) and 400s can never succeed; anything else is retried.
      if (PERMANENT.has(r.error.code)) {
        donePlays.push(r.clientId);
        out.dropped.push(`play:${r.clientId}:${r.error.code}`);
      }
      continue;
    }
    donePlays.push(r.clientId); // recorded true or false (a replay): settled
  }
  if (donePlays.length > 0) out.donePlays = donePlays;
  const sentBookmarks = new Set(sent.bookmarks.map((e) => e.id));
  for (const r of res.bookmarks) {
    if (!sentBookmarks.has(r.id)) continue;
    if (r.error) {
      if (PERMANENT.has(r.error.code)) {
        out.doneBookmarks.push(r.id);
        out.dropped.push(`bookmark:${r.id}:${r.error.code}`);
      }
      continue;
    }
    out.doneBookmarks.push(r.id);
    if (r.bookmark) out.bookmarkRows.push(r.bookmark);
  }
  return out;
}

/**
 * Remove settled entries, but only when the stored entry is the one that was sent (a newer write
 * made while the request was in flight stays queued).
 */
export async function removeSettled(sent: QueueSnapshot, outcome: SyncOutcome): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(["progressQueue", "bookmarkQueue", "playQueue"], "readwrite");
  const pStore = tx.objectStore("progressQueue");
  const bStore = tx.objectStore("bookmarkQueue");
  // A snapshot holds one account's entries, so the item id alone finds the one that was sent.
  const sentP = new Map(sent.progress.map((e) => [e.itemId, e]));
  for (const id of outcome.doneProgress) {
    const was = sentP.get(id);
    if (!was) continue;
    const key: [string, string] = [was.userId, id];
    const cur = await pStore.get(key);
    if (cur && cur.body.clientUpdatedAt === was.body.clientUpdatedAt) await pStore.delete(key);
  }
  const sentB = new Map(sent.bookmarks.map((e) => [e.id, e]));
  for (const id of outcome.doneBookmarks) {
    const cur = await bStore.get(id);
    const was = sentB.get(id);
    if (cur && was && cur.clientUpdatedAt === was.clientUpdatedAt && cur.op === was.op) {
      await bStore.delete(id);
    }
  }
  // A play entry is immutable (its clientId is its identity): delete what was settled.
  const pl = tx.objectStore("playQueue");
  for (const id of outcome.donePlays ?? []) await pl.delete(id);
  await tx.done;
}

/** Client-side last-write-wins: strictly greater `clientUpdatedAt` wins, ties keep the stored row. */
export function lww<T extends { clientUpdatedAt: number }>(stored: T | undefined, incoming: T): T {
  if (!stored) return incoming;
  return incoming.clientUpdatedAt > stored.clientUpdatedAt ? incoming : stored;
}
