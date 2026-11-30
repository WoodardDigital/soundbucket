/** Episode actions shared by the screens: play, download toggle, mark played. */
import type { EpisodeDetail, EpisodeSummary } from "@soundbucket/api";
import { ApiError, api } from "../api/client";
import { session } from "../auth/session.svelte";
import { dismissEpisode } from "../offline/auto-download";
import { episodeDownloads } from "../offline/episode-downloads.svelte";
import { DownloadError } from "../offline/foreground";
import { reportDownloadFailure } from "../offline/report";
import { player } from "../player/engine.svelte";
import { progressStore } from "../progress.svelte";
import { syncRuntime } from "../sync-runtime.svelte";
import { toast } from "../ui/toast.svelte";

type Ep = EpisodeSummary | EpisodeDetail;

/** Tapping Play starts that episode; it never queues the list. */
export async function playEpisode(ep: Ep): Promise<void> {
  try {
    await player.loadEpisodeById(ep.id, { autoplay: true });
  } catch (err) {
    toast.show(
      err instanceof ApiError && err.isNetwork ? "You're offline" : "Can't play that episode",
    );
  }
}

export function downloadMessage(err: unknown): string {
  if (err instanceof DownloadError) return err.message;
  if (err instanceof ApiError) {
    if (err.isNetwork) return "You're offline";
    if (err.status === 403) return "Downloads aren't allowed here";
  }
  return "Download failed, tap to retry";
}

/** The user took the download away by hand: auto-download must never bring it back. */
export async function removeDownloadByHand(episodeId: string): Promise<void> {
  const rec = episodeDownloads.recordOf(episodeId);
  const uid = session.userId;
  if (rec && uid)
    await dismissEpisode(uid, rec.snapshot.episode.podcastId, episodeId).catch(() => {});
  await episodeDownloads.remove(episodeId);
}

/** The download toggle: start, cancel, retry or (with the caller's confirm) remove. */
export async function toggleDownload(
  ep: Ep,
  opts: { confirmRemove?: () => boolean } = {},
): Promise<void> {
  const state = episodeDownloads.stateOf(ep.id);
  if (state === "complete") {
    if (opts.confirmRemove && !opts.confirmRemove()) return;
    await removeDownloadByHand(ep.id);
    return;
  }
  if (state === "downloading" || state === "queued" || state === "preparing") {
    await episodeDownloads.cancel(ep.id);
    return;
  }
  if (state === "error") {
    const rec = episodeDownloads.recordOf(ep.id);
    if (rec?.note === "unsupported_audio_codec") {
      toast.show("Audio can't be extracted. Stream it instead.");
      return;
    }
    await episodeDownloads.retry(ep.id).catch((e) => {
      reportDownloadFailure(e, "episode");
      toast.show(downloadMessage(e));
    });
    return;
  }
  try {
    const detail: EpisodeDetail = "description" in ep ? ep : await api.episode(ep.id);
    let keepVideo = false;
    let showTitle = detail.podcastTitle;
    let coverHash = detail.coverHash;
    if (detail.mediaKind === "video") {
      const show = await api.podcast(detail.podcastId).catch(() => null);
      keepVideo = show?.keepVideo ?? false;
      showTitle = show?.title ?? showTitle;
      coverHash = show?.coverHash ?? coverHash;
    }
    await episodeDownloads.start(detail, { showTitle, coverHash, keepVideo });
  } catch (err) {
    reportDownloadFailure(err, "episode");
    toast.show(downloadMessage(err));
  }
}

/** Mark played or unplayed: a normal progress write, queued like any other. */
export async function setPlayed(ep: Ep, played: boolean): Promise<void> {
  const durationMs = Math.max(1, ep.durationMs ?? ep.progress?.durationMs ?? 1);
  const now = Date.now();
  await syncRuntime.recordProgress(
    ep.id,
    {
      positionMs: played ? durationMs : 0,
      durationMs,
      isFinished: played,
      clientUpdatedAt: now,
    },
    "episode",
  );
  if (!played) void episodeDownloads.clearFinished(ep.id);
}

/**
 * Mark many episodes played or unplayed. Each is the same queued progress write as `setPlayed`
 * (so it works offline), and the queue flushes them together through `POST /api/sync`.
 */
export async function setPlayedMany(eps: Ep[], played: boolean): Promise<void> {
  for (const ep of eps) await setPlayed(ep, played);
}

/** Played state with local writes applied on top of what the server sent. */
export function isEpisodePlayed(ep: Pick<EpisodeSummary, "id" | "progress">): boolean {
  const local = progressStore.get(ep.id);
  if (local && (!ep.progress || local.clientUpdatedAt >= ep.progress.updatedAt))
    return local.isFinished;
  return ep.progress?.isFinished === true;
}

/** Progress of a row: the server's, replaced by a newer local write. */
export function effectiveProgress(
  ep: Pick<EpisodeSummary, "id" | "progress">,
): EpisodeSummary["progress"] {
  const local = progressStore.get(ep.id);
  if (local && (!ep.progress || local.clientUpdatedAt >= ep.progress.updatedAt)) {
    return {
      positionMs: local.positionMs,
      durationMs: local.durationMs,
      isFinished: local.isFinished,
      updatedAt: local.clientUpdatedAt,
    };
  }
  return ep.progress;
}
