/**
 * Background Fetch support for album and playlist downloads, shared by the page and the service
 * worker. Mirrors `bgfetch-sw.ts` but resolves the record in the `musicDownloads` store and writes
 * finished tracks to the shared `tracks/<trackId>` directory. Framework-free.
 */
import {
  BG_BATCH_SIZE,
  type BgEventLike,
  batchFiles,
  failureMessage,
  nextBatch,
  pumpBody,
} from "./bgfetch-sw";
import {
  getMusicDownload,
  type MusicDownloadKind,
  type MusicDownloadRecord,
  updateMusicDownload,
} from "./idb";
import { finalizeTrackPart, isQuotaError, openTrackPart, removeTrackPart } from "./opfs";

export { BG_BATCH_SIZE };

/** `dl:<userId>:<kind>:<targetId>:<n>`. Book ids have one field fewer, so the parsers never collide. */
export function bgIdMusic(
  userId: string,
  kind: MusicDownloadKind,
  targetId: string,
  batch: number,
): string {
  return `dl:${userId}:${kind}:${targetId}:${batch}`;
}

export function parseBgIdMusic(
  id: string,
): { userId: string; kind: MusicDownloadKind; targetId: string; batch: number } | null {
  const m = /^dl:([^:]+):(album|playlist):([^:]+):(\d+)$/.exec(id);
  if (!m) return null;
  return {
    userId: m[1] as string,
    kind: m[2] as MusicDownloadKind,
    targetId: m[3] as string,
    batch: Number(m[4]),
  };
}

export function trackDownloadPath(trackId: string): string {
  return `/api/tracks/${encodeURIComponent(trackId)}/download`;
}

export function trackIdFromUrl(url: string): string | null {
  const m = /^\/api\/tracks\/([^/]+)\/download$/.exec(new URL(url, "https://x.invalid").pathname);
  return m ? decodeURIComponent(m[1] as string) : null;
}

export interface MusicSwDeps {
  /** Best-effort start of the next batch; resolves false when the browser refuses. */
  startNextBatch?(rec: MusicDownloadRecord, batch: number): Promise<boolean>;
  prefetchCovers?(rec: MusicDownloadRecord): Promise<void>;
}

export async function handleMusicBgSuccess(ev: BgEventLike, deps: MusicSwDeps = {}): Promise<void> {
  const reg = ev.registration;
  const parsed = parseBgIdMusic(reg.id);
  if (!parsed) return;
  const { userId, kind, targetId } = parsed;
  let rec = await getMusicDownload(userId, kind, targetId);
  if (!rec) return; // removed while downloading

  let failure: string | null = null;
  for (const r of await reg.matchAll()) {
    const trackId = trackIdFromUrl(r.request.url);
    const file = rec.files.find((f) => f.trackId === trackId);
    if (!file || file.done) continue;
    try {
      const res = await r.responseReady;
      if (!res.ok || !res.body) throw new Error(`status ${res.status}`);
      const { writable } = await openTrackPart(file.trackId, false);
      const written = await pumpBody(res.body, writable);
      if (written !== file.size) {
        await removeTrackPart(file.trackId);
        throw new Error("size mismatch");
      }
      await finalizeTrackPart(file.trackId);
      rec = (await updateMusicDownload(userId, kind, targetId, (d) => {
        const f = d.files.find((x) => x.trackId === file.trackId);
        if (f) {
          f.done = true;
          f.bytesDone = f.size;
        }
      })) as MusicDownloadRecord;
    } catch (err) {
      failure = isQuotaError(err) ? "Not enough space" : "Download failed, tap to retry";
      await removeTrackPart(file.trackId);
    }
  }

  if (failure) {
    await updateMusicDownload(userId, kind, targetId, (d) => {
      d.status = "error";
      d.error = failure as string;
      delete d.bgId;
    });
    return;
  }

  const fresh = (await getMusicDownload(userId, kind, targetId)) as MusicDownloadRecord;
  if (fresh.files.every((f) => f.done)) {
    const done = (await updateMusicDownload(userId, kind, targetId, (d) => {
      d.status = "complete";
      d.bytesTotal = d.files.reduce((s, f) => s + f.size, 0);
      delete d.error;
      delete d.note;
      delete d.bgId;
    })) as MusicDownloadRecord;
    try {
      await deps.prefetchCovers?.(done);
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

  const next = nextBatch(fresh.files);
  let started = false;
  try {
    started = next >= 0 ? ((await deps.startNextBatch?.(fresh, next)) ?? false) : false;
  } catch {
    started = false;
  }
  if (!started) {
    await updateMusicDownload(userId, kind, targetId, (d) => {
      d.status = "queued";
      d.via = "foreground";
      delete d.bgId;
    });
  }
}

export async function handleMusicBgFail(ev: BgEventLike): Promise<void> {
  const parsed = parseBgIdMusic(ev.registration.id);
  if (!parsed) return;
  const { userId, kind, targetId, batch } = parsed;
  const rec = await getMusicDownload(userId, kind, targetId);
  if (!rec) return;
  for (const f of batchFiles(rec.files, batch)) if (!f.done) await removeTrackPart(f.trackId);
  await updateMusicDownload(userId, kind, targetId, (d) => {
    d.status = "error";
    d.error = failureMessage((ev.registration as { failureReason?: string }).failureReason);
    delete d.bgId;
  });
}

export async function handleMusicBgAbort(ev: BgEventLike): Promise<void> {
  const parsed = parseBgIdMusic(ev.registration.id);
  if (!parsed) return;
  const { userId, kind, targetId, batch } = parsed;
  const rec = await getMusicDownload(userId, kind, targetId);
  if (!rec) return;
  for (const f of batchFiles(rec.files, batch)) if (!f.done) await removeTrackPart(f.trackId);
  await updateMusicDownload(userId, kind, targetId, (d) => {
    d.status = "paused";
    d.note = "Cancelled";
    delete d.bgId;
  });
}
