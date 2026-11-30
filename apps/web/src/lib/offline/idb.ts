/**
 * IndexedDB (`soundbucket`, version 3). Framework-free: imported by the page and by the service worker.
 * Version 2 is an additive upgrade: `musicDownloads`, `playQueue` and `bookSpeed`. Version 3 adds
 * `episodeDownloads`.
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

export type BookmarkQueueEntry =
  | {
      id: string;
      op: "upsert";
      clientUpdatedAt: number;
      body: { itemId: string; positionMs: number; note: string; clientUpdatedAt: number };
    }
  | { id: string; op: "delete"; clientUpdatedAt: number; body: { clientUpdatedAt: number } };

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

export type PlayQueueEntry = PlayPut;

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
  progressQueue: { key: string; value: ProgressQueueEntry };
  bookmarkQueue: { key: string; value: BookmarkQueueEntry };
  meta: { key: string; value: { key: string; value: unknown } };
  musicDownloads: {
    key: [string, string, string];
    value: MusicDownloadRecord;
    indexes: { byUser: string };
  };
  playQueue: { key: string; value: PlayQueueEntry };
  bookSpeed: { key: string; value: BookSpeedRow };
}

export type SBDb = IDBPDatabase<SBSchema>;

let dbPromise: Promise<SBDb> | null = null;

export function getDb(): Promise<SBDb> {
  dbPromise ??= openDB<SBSchema>("soundbucket", DB_VERSION, {
    upgrade(db, oldVersion) {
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
    },
  });
  return dbPromise;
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

export const DB_VERSION = 3;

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
