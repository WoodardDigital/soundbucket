/** Page-side glue that runs auto-download with the real dependencies (app start, foreground, shows refresh). */
import { api } from "../api/client";
import { PERIODIC_MIN_MS, PERIODIC_TAG, runAutoDownload } from "./auto-download";
import { episodeDownloads } from "./episode-downloads.svelte";
import { networkGate } from "./foreground";

let running = false;

/** Ask Chrome for periodic sync where it exists (minimum 12 h); silently absent elsewhere. */
export async function registerPeriodicSync(): Promise<void> {
  try {
    const reg = await navigator.serviceWorker?.ready;
    const ps = (
      reg as unknown as {
        periodicSync?: { register(tag: string, o: { minInterval: number }): Promise<void> };
      }
    )?.periodicSync;
    await ps?.register(PERIODIC_TAG, { minInterval: PERIODIC_MIN_MS });
  } catch {
    // not allowed or unsupported: auto-download waits for the next open
  }
}

/** One pass. Never throws; never runs offline; always respects Wi-Fi-only and the space check. */
export async function runAutoNow(userId: string): Promise<string[]> {
  if (running || typeof navigator === "undefined") return [];
  running = true;
  try {
    const conn = (navigator as unknown as { connection?: { type?: string; saveData?: boolean } })
      .connection;
    const started = await runAutoDownload({
      userId,
      online: () => navigator.onLine,
      networkOk: () => networkGate(episodeDownloads.wifiOnly, conn) === "ok",
      spaceOk: async () => {
        const est = await navigator.storage?.estimate?.().catch(() => undefined);
        if (!est || est.quota === undefined || est.usage === undefined) return true;
        return est.quota - est.usage > 1_000_000_000;
      },
      episodesOf: async (id) =>
        (await api.podcastEpisodes(id, { sort: "newest", limit: 30 })).episodes,
      episode: (id) => api.episode(id),
      showInfo: async (id) => {
        const p = await api.podcast(id);
        return { title: p.title, coverHash: p.coverHash, keepVideo: p.keepVideo };
      },
      records: () => episodeDownloads.records,
      start: (ep, o) => episodeDownloads.start(ep, o),
      // superseded auto copies are dropped, not "removed by hand": they may come back if unplayed
      remove: (id) => episodeDownloads.remove(id),
    });
    if (started.length > 0) void registerPeriodicSync();
    return started;
  } catch {
    return [];
  } finally {
    running = false;
  }
}
