/**
 * Background Fetch handlers for podcast episodes, shared by the page tests and the service worker.
 * Registration id `dl:<userId>:ep:<episodeId>:<n>` resolves the record in `episodeDownloads`; the
 * single response is written to `episodes/<episodeId>`. Framework-free.
 */
import { type BgEventLike, failureMessage, pumpBody } from "./bgfetch-sw";
import { episodeIdFromUrl, parseBgIdEpisode } from "./episode-downloads";
import { type EpisodeDownloadRecord, getEpisodeDownload, updateEpisodeDownload } from "./idb";
import { finalizeEpisodePart, isQuotaError, openEpisodePart, removeEpisodePart } from "./opfs";

export interface EpisodeSwDeps {
  prefetchCovers?(rec: EpisodeDownloadRecord): Promise<void>;
}

/** True when the registration belongs to an episode download. */
export function isEpisodeReg(id: string): boolean {
  return parseBgIdEpisode(id) !== null;
}

export async function handleEpisodeBgSuccess(
  ev: BgEventLike,
  deps: EpisodeSwDeps = {},
): Promise<void> {
  const reg = ev.registration;
  const parsed = parseBgIdEpisode(reg.id);
  if (!parsed) return;
  const { userId, episodeId } = parsed;
  const rec = await getEpisodeDownload(userId, episodeId);
  if (!rec) return; // removed while downloading

  let failure: string | null = null;
  let written = 0;
  for (const r of await reg.matchAll()) {
    if (episodeIdFromUrl(r.request.url) !== episodeId) continue;
    try {
      const res = await r.responseReady;
      if (!res.ok || !res.body) throw new Error(`status ${res.status}`);
      const { writable } = await openEpisodePart(episodeId, false);
      written = await pumpBody(res.body, writable);
      const expected = rec.file.size;
      if (written <= 0 || (expected > 0 && written !== expected)) {
        await removeEpisodePart(episodeId);
        throw new Error("size mismatch");
      }
      await finalizeEpisodePart(episodeId);
    } catch (err) {
      failure = isQuotaError(err) ? "Not enough space" : "Download failed, tap to retry";
      await removeEpisodePart(episodeId);
    }
  }
  if (!failure && written === 0) failure = "Download failed, tap to retry";

  if (failure) {
    await updateEpisodeDownload(userId, episodeId, (d) => {
      d.status = "error";
      d.error = failure as string;
      delete d.bgId;
    });
    return;
  }
  const done = (await updateEpisodeDownload(userId, episodeId, (d) => {
    d.status = "complete";
    d.file.done = true;
    d.file.size = written;
    d.file.bytesDone = written;
    d.bytesTotal = written;
    delete d.error;
    delete d.note;
    delete d.bgId;
  })) as EpisodeDownloadRecord;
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
}

export async function handleEpisodeBgFail(ev: BgEventLike): Promise<void> {
  const parsed = parseBgIdEpisode(ev.registration.id);
  if (!parsed) return;
  const rec = await getEpisodeDownload(parsed.userId, parsed.episodeId);
  if (!rec) return;
  await removeEpisodePart(parsed.episodeId);
  await updateEpisodeDownload(parsed.userId, parsed.episodeId, (d) => {
    d.status = "error";
    d.error = failureMessage(ev.registration.failureReason);
    delete d.bgId;
  });
}

export async function handleEpisodeBgAbort(ev: BgEventLike): Promise<void> {
  const parsed = parseBgIdEpisode(ev.registration.id);
  if (!parsed) return;
  const rec = await getEpisodeDownload(parsed.userId, parsed.episodeId);
  if (!rec) return;
  await removeEpisodePart(parsed.episodeId);
  await updateEpisodeDownload(parsed.userId, parsed.episodeId, (d) => {
    d.status = "paused";
    d.note = "Cancelled";
    delete d.bgId;
  });
}
