/**
 * Background Fetch support shared by the page and the service worker. Framework-free: imports only
 * idb.ts and opfs.ts (the same OPFS and IndexedDB code runs in both contexts).
 */
import { type DownloadRecord, getDownload, updateDownload } from "./idb";
import {
  finalizePart,
  isQuotaError,
  openPartWritable,
  removePart,
  type WritableLike,
} from "./opfs";

/** At most this many requests per registration (below the server's SB_DOWNLOAD_MAX_BG_PER_USER default of 6). */
export const BG_BATCH_SIZE = 4;

export function bgId(userId: string, itemId: string, batch: number): string {
  return `dl:${userId}:${itemId}:${batch}`;
}

export function parseBgId(id: string): { userId: string; itemId: string; batch: number } | null {
  const m = /^dl:([^:]+):([^:]+)(?::(\d+))?$/.exec(id);
  if (!m) return null;
  return { userId: m[1] as string, itemId: m[2] as string, batch: m[3] ? Number(m[3]) : 0 };
}

/** Files of a batch, by index, in `files` order. */
export function batchFiles<T>(files: T[], batch: number): T[] {
  return files.slice(batch * BG_BATCH_SIZE, batch * BG_BATCH_SIZE + BG_BATCH_SIZE);
}

export function batchCount(fileCount: number): number {
  return Math.ceil(fileCount / BG_BATCH_SIZE);
}

/** First batch index that still has a file not done, or -1 when everything is done. */
export function nextBatch(files: { done: boolean }[]): number {
  const i = files.findIndex((f) => !f.done);
  return i < 0 ? -1 : Math.floor(i / BG_BATCH_SIZE);
}

export function failureMessage(reason: string | undefined): string {
  switch (reason) {
    case "quota-exceeded":
      return "Not enough space";
    case "bad-status":
      return "Server refused the download, sign in again";
    default:
      return "Download failed, tap to retry";
  }
}

export function fileIdFromUrl(url: string, itemId: string): string | null {
  const m = new RegExp(`/api/items/${encodeURIComponent(itemId)}/files/([^/]+)/download`).exec(
    new URL(url, "https://x.invalid").pathname,
  );
  return m ? decodeURIComponent(m[1] as string) : null;
}

export interface BgRecordLike {
  request: { url: string };
  responseReady: Promise<Response>;
}

export interface BgRegLike {
  id: string;
  failureReason?: string;
  matchAll(): Promise<BgRecordLike[]>;
}

export interface BgEventLike {
  registration: BgRegLike;
  waitUntil(p: Promise<unknown>): void;
  updateUI?(opts: { title?: string }): Promise<void>;
}

export interface SwDeps {
  /** Best-effort start of the next batch for an item; resolves false when the browser refuses. */
  startNextBatch?(rec: DownloadRecord, batch: number): Promise<boolean>;
  /** Prefetch cover thumb and full into the cover cache. */
  prefetchCovers?(rec: DownloadRecord): Promise<void>;
  openWindow?(path: string): Promise<void>;
}

/** Stream a response body into a writable and close it. Returns bytes written. */
export async function pumpBody(
  body: ReadableStream<Uint8Array>,
  writable: WritableLike,
): Promise<number> {
  let n = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writable.write(value as BufferSource);
      n += value.byteLength;
    }
    await writable.close();
  } catch (err) {
    try {
      await writable.close();
    } catch {
      // ignore
    }
    throw err;
  }
  return n;
}

export async function handleBgSuccess(ev: BgEventLike, deps: SwDeps = {}): Promise<void> {
  const reg = ev.registration;
  const parsed = parseBgId(reg.id);
  if (!parsed) return;
  const { userId, itemId } = parsed;
  let rec = await getDownload(userId, itemId);
  if (!rec) return; // removed while downloading

  let failure: string | null = null;
  const records = await reg.matchAll();
  for (const r of records) {
    const fileId = fileIdFromUrl(r.request.url, itemId);
    const file = rec.files.find((f) => f.fileId === fileId);
    if (!file || file.done) continue;
    try {
      const res = await r.responseReady;
      if (!res.ok || !res.body) throw new Error(`status ${res.status}`);
      const { writable } = await openPartWritable(itemId, file.fileId, false);
      const written = await pumpBody(res.body, writable);
      if (written !== file.size) {
        await removePart(itemId, file.fileId);
        throw new Error("size mismatch");
      }
      await finalizePart(itemId, file.fileId);
      rec = (await updateDownload(userId, itemId, (d) => {
        const f = d.files.find((x) => x.fileId === file.fileId);
        if (f) {
          f.done = true;
          f.bytesDone = f.size;
        }
      })) as DownloadRecord;
    } catch (err) {
      failure = isQuotaError(err) ? "Not enough space" : "Download failed, tap to retry";
      await removePart(itemId, file.fileId);
    }
  }

  if (failure) {
    await updateDownload(userId, itemId, (d) => {
      d.status = "error";
      d.error = failure as string;
      delete d.bgId;
    });
    return;
  }

  const fresh = (await getDownload(userId, itemId)) as DownloadRecord;
  if (fresh.files.every((f) => f.done)) {
    await updateDownload(userId, itemId, (d) => {
      d.status = "complete";
      d.bytesTotal = d.files.reduce((s, f) => s + f.size, 0);
      delete d.error;
      delete d.note;
      delete d.bgId;
    });
    try {
      await deps.prefetchCovers?.(fresh);
    } catch {
      // covers are optional
    }
    try {
      await ev.updateUI?.({ title: "Downloaded" });
    } catch {
      // ignore
    }
    return;
  }

  // More batches remain.
  const next = nextBatch(fresh.files);
  let started = false;
  try {
    started = next >= 0 ? ((await deps.startNextBatch?.(fresh, next)) ?? false) : false;
  } catch {
    started = false;
  }
  if (!started) {
    // The foreground downloader finishes the rest the next time the app opens.
    await updateDownload(userId, itemId, (d) => {
      d.status = "queued";
      d.via = "foreground";
      delete d.bgId;
    });
  }
}

export async function handleBgFail(ev: BgEventLike): Promise<void> {
  const reg = ev.registration;
  const parsed = parseBgId(reg.id);
  if (!parsed) return;
  const { userId, itemId, batch } = parsed;
  const rec = await getDownload(userId, itemId);
  if (!rec) return;
  for (const f of batchFiles(rec.files, batch)) if (!f.done) await removePart(itemId, f.fileId);
  await updateDownload(userId, itemId, (d) => {
    d.status = "error";
    d.error = failureMessage(reg.failureReason);
    delete d.bgId;
  });
}

export async function handleBgAbort(ev: BgEventLike): Promise<void> {
  const parsed = parseBgId(ev.registration.id);
  if (!parsed) return;
  const { userId, itemId, batch } = parsed;
  const rec = await getDownload(userId, itemId);
  if (!rec) return;
  for (const f of batchFiles(rec.files, batch)) if (!f.done) await removePart(itemId, f.fileId);
  await updateDownload(userId, itemId, (d) => {
    d.status = "paused";
    d.note = "Cancelled";
    delete d.bgId;
  });
}

export async function handleBgClick(deps: SwDeps): Promise<void> {
  await deps.openWindow?.("/library/downloads");
}
