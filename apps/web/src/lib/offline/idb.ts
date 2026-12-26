/**
 * IndexedDB (`soundbucket`, version 4). Framework-free: imported by the page and by the service worker.
 * Version 2 is an additive upgrade: `musicDownloads`, `playQueue` and `bookSpeed`. Version 3 adds
 * `episodeDownloads`. Version 4 records which account queued each progress, bookmark and play entry
 * (`userId`, indexed `byUser`) so a sync only ever sends the signed-in account's entries. The
 * progress queue's key becomes `[userId, itemId]`; entries queued before version 4 are given to the
 * last signed-in user (`meta.lastUser`), who recorded them.
 */

import type {
  AlbumDetail,
  EpisodeDetail,
  ItemDetail,
  PlaylistDetail,
  PlayPut,
} from "@soundbucket/api";
import { type DBSchema, type IDBPDatabase, openDB } from "idb";

export type DownloadStatus = "queued" | "downloading" | "paused" | "complete" | "error";
export type DownloadVia = "bgfetch" | "foreground";

export interface DownloadFile {
  fileId: string;
  size: number;
  bytesDone: number;
  done: boolean;
  /** Strong ETag of the first response, used as `If-Range` when resuming (foreground path). */
  etag?: string;
}

export interface DownloadRecord {
  userId: string;
  itemId: string;
  status: DownloadStatus;
  via: DownloadVia;
  /** Background Fetch registration id of the batch in flight. */
  bgId?: string;
  files: DownloadFile[];
  detail: ItemDetail;
  bytesTotal: number;
  addedAt: number;
  error?: string;
  /** Free-text note shown next to the status ("Cancelled", "Waiting for Wi-Fi"). */
  note?: string;
  /** The item is gone from the server (404 on refresh) but stays playable. */
  gone?: boolean;
}

export interface ProgressQueueEntry {
  /** The account that recorded it; only that account's sync sends it. */
  userId: string;
  itemId: string;
  /** Absent on entries queued before phase 4: those are books. */
  targetType?: "book" | "episode";
  body: {
    positionMs: number;
    durationMs: number;
    isFinished: boolean;
    clientUpdatedAt: number;
    deviceId: string;
    listenedMs?: number;
    /** False when played from an offline copy (no bandwidth). Absent on old entries = streamed. */
    streamed?: boolean;
  };
}

export type BookmarkQueueEntry = { userId: string } & (
  | {
      id: string;
      op: "upsert";
      clientUpdatedAt: number;
      body: { itemId: string; positionMs: number; note: string; clientUpdatedAt: number };
    }
  | { id: string; op: "delete"; clientUpdatedAt: number; body: { clientUpdatedAt: number } }
);

export type MusicDownloadKind = "album" | "playlist";

/** One track of a music download. The OPFS key is the track id (`tracks/<trackId>`). */
export interface MusicDownloadFile {
  trackId: string;
  size: number;
  bytesDone: number;
  done: boolean;
  etag?: string;
}

export interface MusicDownloadRecord {
  userId: string;
  kind: MusicDownloadKind;
  targetId: string;
  status: DownloadStatus;
  via: DownloadVia;
  bgId?: string;
  files: MusicDownloadFile[];
  /** Snapshot of the album or playlist for offline browsing. */
  snapshot: AlbumDetail | PlaylistDetail;
  bytesTotal: number;
  addedAt: number;
  error?: string;
  note?: string;
  /** The album or playlist is gone from the server (404 on refresh) but stays playable. */
  gone?: boolean;
  /** Playlist tracks left out because the caller may not download them. */
  skipped?: number;
}

/** A music play waiting to be sent, with the account that played it. */
export type PlayQueueEntry = PlayPut & { userId: string };

export interface BookSpeedRow {
  itemId: string;
  speed: number;
}

export type EpisodeDownloadStatus = DownloadStatus | "preparing";

export interface EpisodeDownloadFile {
  size: number;
  bytesDone: number;
  done: boolean;
  etag?: string;
}

/** One downloaded (or downloading) podcast episode. The OPFS key is `episodes/<episodeId>`. */
export interface EpisodeDownloadRecord {
  userId: string;
  episodeId: string;
  status: EpisodeDownloadStatus;
  via: DownloadVia;
  bgId?: string;
  file: EpisodeDownloadFile;
  /** Snapshot for offline browsing: the episode plus the show's title and cover. */
  snapshot: { episode: EpisodeDetail; showTitle: string; coverHash: string | null };
  bytesTotal: number;
  /** False only when the show keeps video and the original file was downloaded. */
  audioOnly: boolean;
  /** Started by auto-download rather than by hand. */
  auto: boolean;
  addedAt: number;
  /** When the snapshot was last refreshed from the server (absent: it is as old as `addedAt`). */
  refreshedAt?: number;
  /** When the player (or a sync result) reported the episode finished. */
  finishedAt?: number;
  error?: string;
  note?: string;
  /** The episode is gone from the server (404 on refresh) but stays playable. */
  gone?: boolean;
}

export interface SBSchema extends DBSchema {
  episodeDownloads: {
    key: [string, string];
    value: EpisodeDownloadRecord;
    indexes: { byUser: string };
  };
  downloads: { key: [string, string]; value: DownloadRecord; indexes: { byUser: string } };
  progressQueue: {
    key: [string, string];
    value: ProgressQueueEntry;
    indexes: { byUser: string };
  };
  bookmarkQueue: { key: string; value: BookmarkQueueEntry; indexes: { byUser: string } };
  meta: { key: string; value: { key: string; value: unknown } };
  musicDownloads: {
    key: [string, string, string];
    value: MusicDownloadRecord;
    indexes: { byUser: string };
  };
  playQueue: { key: string; value: PlayQueueEntry; indexes: { byUser: string } };
  bookSpeed: { key: string; value: BookSpeedRow };
}

export type SBDb = IDBPDatabase<SBSchema>;

/** Owner of queued entries from before version 4 when no last user was known. */
export const UNKNOWN_OWNER = "";

let dbPromise: Promise<SBDb> | null = null;

/** Why the last open failed (an upgrade that was rolled back), or null. Cleared by the next good open. */
export let dbOpenError: Error | null = null;

export function getDb(): Promise<SBDb> {
  if (dbPromise) return dbPromise;
  const opening = openDB<SBSchema>("soundbucket", DB_VERSION, {
    // A newer build (another tab or the new worker) wants to upgrade: let go so it is not blocked.
    blocking() {
      void dbPromise?.then((db) => db.close());
      dbPromise = null;
    },
    terminated() {
      dbPromise = null;
    },
    upgrade(db, oldVersion, _newVersion, tx) {
      if (oldVersion < 1) {
        const dl = db.createObjectStore("downloads", { keyPath: ["userId", "itemId"] });
        dl.createIndex("byUser", "userId");
        db.createObjectStore("progressQueue", { keyPath: "itemId" });
        db.createObjectStore("bookmarkQueue", { keyPath: "id" });
        db.createObjectStore("meta", { keyPath: "key" });
      }
      if (oldVersion < 2) {
        const md = db.createObjectStore("musicDownloads", {
          keyPath: ["userId", "kind", "targetId"],
        });
        md.createIndex("byUser", "userId");
        db.createObjectStore("playQueue", { keyPath: "clientId" });
        db.createObjectStore("bookSpeed", { keyPath: "itemId" });
      }
      if (oldVersion < 3) {
        const ed = db.createObjectStore("episodeDownloads", {
          keyPath: ["userId", "episodeId"],
        });
        ed.createIndex("byUser", "userId");
      }
      if (oldVersion < 4) {
        // An error aborts the whole upgrade (nothing half-migrated is kept) and the open fails; the
        // next getDb() tries again from the old version.
        upgradeQueuesToV4(db, tx).catch((err) => {
          console.error("IndexedDB upgrade to v4 failed; will retry on next open", err);
          tx.done.catch(() => {}); // the abort rejects it; openDB reports the failure
          try {
            tx.abort();
          } catch {
            // already finished or aborted
          }
        });
      }
    },
  });
  dbPromise = opening;
  opening.then(
    () => {
      if (dbPromise === opening) dbOpenError = null;
    },
    (err) => {
      // Do not keep a rejected promise: every offline feature would stay broken until a reload.
      if (dbPromise === opening) dbPromise = null;
      dbOpenError = err instanceof Error ? err : new Error(String(err));
    },
  );
  return opening;
}

/**
 * Version 4: owner on every queued entry. Runs inside the upgrade transaction (only IndexedDB
 * requests are awaited, so it stays active); the database opens once this is done. Entries already
 * queued are given to the last signed-in user; with no known user they are kept under
 * `UNKNOWN_OWNER` (never sent; see `adoptLegacyQueue` in progress-queue.ts).
 */
async function upgradeQueuesToV4(
  db: IDBPDatabase<SBSchema>,
  // biome-ignore lint/suspicious/noExplicitAny: the upgrade transaction spans every store
  tx: any,
): Promise<void> {
  const last = (await tx.objectStore("meta").get("lastUser")) as
    | { value?: { id?: unknown } }
    | undefined;
  const owner = typeof last?.value?.id === "string" ? last.value.id : UNKNOWN_OWNER;
  const legacyProgress = (await tx.objectStore("progressQueue").getAll()) as Omit<
    ProgressQueueEntry,
    "userId"
  >[];
  db.deleteObjectStore("progressQueue");
  const pq = db.createObjectStore("progressQueue", { keyPath: ["userId", "itemId"] });
  pq.createIndex("byUser", "userId");
  for (const e of legacyProgress) await pq.put({ ...e, userId: owner });
  for (const name of ["bookmarkQueue", "playQueue"] as const) {
    const store = tx.objectStore(name);
    store.createIndex("byUser", "userId");
    for (const e of (await store.getAll()) as { userId?: string }[]) {
      if (typeof e.userId !== "string") await store.put({ ...e, userId: owner });
    }
  }
}

/** Every download record on this device, of every user (the pinned cover cache spans them all). */
export async function listAllDownloadRecords(): Promise<{
  books: DownloadRecord[];
  music: MusicDownloadRecord[];
  episodes: EpisodeDownloadRecord[];
}> {
  const db = await getDb();
  const [books, music, episodes] = await Promise.all([
    db.getAll("downloads"),
    db.getAll("musicDownloads"),
    db.getAll("episodeDownloads"),
  ]);
  return { books, music, episodes };
}

/** Test hook: forget the cached connection so a fresh fake database is opened. */
export async function resetDbForTests(): Promise<void> {
  if (dbPromise) (await dbPromise).close();
  dbPromise = null;
}

export async function getMeta<T>(key: string): Promise<T | undefined> {
  const row = await (await getDb()).get("meta", key);
  return row?.value as T | undefined;
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  await (await getDb()).put("meta", { key, value });
}

/** A random UUID created once per browser profile. */
export async function getDeviceId(): Promise<string> {
  const existing = await getMeta<string>("deviceId");
  if (existing) return existing;
  const id = crypto.randomUUID();
  await setMeta("deviceId", id);
  return id;
}

export async function getDownload(
  userId: string,
  itemId: string,
): Promise<DownloadRecord | undefined> {
  return (await getDb()).get("downloads", [userId, itemId]);
}

export async function putDownload(rec: DownloadRecord): Promise<void> {
  await (await getDb()).put("downloads", rec);
}

export async function deleteDownload(userId: string, itemId: string): Promise<void> {
  await (await getDb()).delete("downloads", [userId, itemId]);
}

export async function listDownloads(userId: string): Promise<DownloadRecord[]> {
  return (await getDb()).getAllFromIndex("downloads", "byUser", userId);
}

/** Read-modify-write a download record in one transaction. Returns the new record, or undefined. */
export async function updateDownload(
  userId: string,
  itemId: string,
  fn: (rec: DownloadRecord) => void,
): Promise<DownloadRecord | undefined> {
  const db = await getDb();
  const tx = db.transaction("downloads", "readwrite");
  const rec = await tx.store.get([userId, itemId]);
  if (rec) {
    fn(rec);
    await tx.store.put(rec);
  }
  await tx.done;
  return rec;
}

// ---- music downloads ----------------------------------------------------------------------------

export async function getMusicDownload(
  userId: string,
  kind: MusicDownloadKind,
  targetId: string,
): Promise<MusicDownloadRecord | undefined> {
  return (await getDb()).get("musicDownloads", [userId, kind, targetId]);
}

export async function putMusicDownload(rec: MusicDownloadRecord): Promise<void> {
  await (await getDb()).put("musicDownloads", rec);
}

export async function deleteMusicDownload(
  userId: string,
  kind: MusicDownloadKind,
  targetId: string,
): Promise<void> {
  await (await getDb()).delete("musicDownloads", [userId, kind, targetId]);
}

export async function listMusicDownloads(userId: string): Promise<MusicDownloadRecord[]> {
  return (await getDb()).getAllFromIndex("musicDownloads", "byUser", userId);
}

/** Read-modify-write a music download record in one transaction. */
export async function updateMusicDownload(
  userId: string,
  kind: MusicDownloadKind,
  targetId: string,
  fn: (rec: MusicDownloadRecord) => void,
): Promise<MusicDownloadRecord | undefined> {
  const db = await getDb();
  const tx = db.transaction("musicDownloads", "readwrite");
  const rec = await tx.store.get([userId, kind, targetId]);
  if (rec) {
    fn(rec);
    await tx.store.put(rec);
  }
  await tx.done;
  return rec;
}

// ---- episode downloads --------------------------------------------------------------------------

export const DB_VERSION = 4;

export async function getEpisodeDownload(
  userId: string,
  episodeId: string,
): Promise<EpisodeDownloadRecord | undefined> {
  return (await getDb()).get("episodeDownloads", [userId, episodeId]);
}

export async function putEpisodeDownload(rec: EpisodeDownloadRecord): Promise<void> {
  await (await getDb()).put("episodeDownloads", rec);
}

export async function deleteEpisodeDownload(userId: string, episodeId: string): Promise<void> {
  await (await getDb()).delete("episodeDownloads", [userId, episodeId]);
}

export async function listEpisodeDownloads(userId: string): Promise<EpisodeDownloadRecord[]> {
  return (await getDb()).getAllFromIndex("episodeDownloads", "byUser", userId);
}

/** Read-modify-write an episode download record in one transaction. */
export async function updateEpisodeDownload(
  userId: string,
  episodeId: string,
  fn: (rec: EpisodeDownloadRecord) => void,
): Promise<EpisodeDownloadRecord | undefined> {
  const db = await getDb();
  const tx = db.transaction("episodeDownloads", "readwrite");
  const rec = await tx.store.get([userId, episodeId]);
  if (rec) {
    fn(rec);
    await tx.store.put(rec);
  }
  await tx.done;
  return rec;
}

// ---- per-book speed -----------------------------------------------------------------------------

export async function getBookSpeed(itemId: string): Promise<number | undefined> {
  return (await (await getDb()).get("bookSpeed", itemId))?.speed;
}

export async function setBookSpeed(itemId: string, speed: number): Promise<void> {
  await (await getDb()).put("bookSpeed", { itemId, speed });
}
