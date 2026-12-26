/** Reactive wrapper around EpisodeDownloadManager with the real browser dependencies. */
import type { EpisodeDetail } from "@soundbucket/api";
import { untrack } from "svelte";
import { api } from "../api/client";
import { syncRuntime } from "../sync-runtime.svelte";
import { prefetchCoverList, schedulePinnedCoverReconcile } from "./covers";
import {
  EpisodeDownloadManager,
  type EpisodeState,
  type RemoveFinishedSetting,
  type StartOptions,
} from "./episode-downloads";
import { DownloadError } from "./foreground";
import type { EpisodeDownloadRecord } from "./idb";
import type { BgApiLike } from "./manager";
import {
  canSaveFiles,
  episodeFile,
  episodePartSize,
  finalizeEpisodePart,
  openEpisodePart,
  removeAllEpisodes,
  removeEpisode,
  removeEpisodePart,
  UNSUPPORTED_MESSAGE,
} from "./opfs";
import { watchDownloadErrors } from "./report";

async function realBgApi(): Promise<BgApiLike | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  if (!("BackgroundFetchManager" in self)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg?.active) return null;
  return (reg as unknown as { backgroundFetch?: BgApiLike }).backgroundFetch ?? null;
}

class EpisodeDownloadsStore {
  records = $state<EpisodeDownloadRecord[]>([]);
  tick = $state(0);
  ready = $state(false);
  wifiOnly = $state(true);
  removeFinished = $state<RemoveFinishedSetting>("never");
  error = $state<string | null>(null);

  readonly manager: EpisodeDownloadManager;

  constructor() {
    this.manager = new EpisodeDownloadManager({
      fetch: (...a) => fetch(...a),
      partSize: (id) => episodePartSize(id),
      openPart: async (id, append) => {
        const { writable } = await openEpisodePart(id, append);
        return { writable };
      },
      finalize: (id) => finalizeEpisodePart(id),
      removePart: (id) => removeEpisodePart(id),
      removeFile: async (id) => {
        await removeEpisode(id);
        schedulePinnedCoverReconcile();
      },
      removeAllFiles: async () => {
        await removeAllEpisodes();
        schedulePinnedCoverReconcile();
      },
      prepareAudio: (id) => api.prepareEpisodeAudio(id),
      audioState: (id) => api.episodeAudio(id),
      bgApi: realBgApi,
      storageEstimate: async () => (await navigator.storage?.estimate?.()) ?? {},
      persist: async () => (await navigator.storage?.persist?.()) ?? false,
      connection: () =>
        (navigator as unknown as { connection?: { type?: string; saveData?: boolean } }).connection,
      prefetchCovers: async (rec) => {
        await prefetchCoverList(
          [{ id: rec.snapshot.episode.podcastId, coverHash: rec.snapshot.coverHash }],
          ["thumb", "full"],
        );
      },
      sleep: (ms, signal) =>
        new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, ms);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new DOMException("aborted", "AbortError"));
            },
            { once: true },
          );
        }),
      wakeLock: {
        async acquire() {
          const wl = (
            navigator as unknown as {
              wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> };
            }
          ).wakeLock;
          if (!wl) return () => {};
          const sentinel = await wl.request("screen");
          return () => void sentinel.release().catch(() => undefined);
        },
      },
      now: () => Date.now(),
    });
    this.manager.onChange(() => this.syncState());
    // A finished episode (written by the player or reported by a sync result) starts the removal clock.
    const finished = (id: string) => void this.manager.markFinished(id);
    syncRuntime.onEpisodeFinished = finished;
    syncRuntime.onLocalEpisodeFinished = finished;
  }

  private readonly errorWatch = watchDownloadErrors<EpisodeDownloadRecord>(
    (r) => r.episodeId,
    () => "episode",
  );

  private syncState(): void {
    const list = this.manager.list();
    this.errorWatch.check(list);
    this.records = list;
    this.wifiOnly = this.manager.wifiOnly;
    this.removeFinished = this.manager.removeFinished;
    this.tick = untrack(() => this.tick) + 1;
  }

  async init(userId: string): Promise<void> {
    try {
      await this.manager.load(userId);
      this.error = null;
      await this.manager.sweepFinished();
    } catch (err) {
      this.error = err instanceof Error ? err.message : "Episode downloads unavailable";
    }
    this.ready = true;
    this.syncState();
  }

  reset(): void {
    this.manager.unload();
    this.errorWatch.reset();
    this.records = [];
    this.ready = false;
  }

  get completed(): EpisodeDownloadRecord[] {
    return this.records.filter((r) => r.status === "complete");
  }
  get active(): EpisodeDownloadRecord[] {
    return this.records.filter((r) => r.status !== "complete");
  }
  get totalBytes(): number {
    void this.tick;
    return this.manager.totalBytes();
  }

  recordOf(id: string): EpisodeDownloadRecord | undefined {
    void this.tick;
    return this.manager.get(id);
  }
  stateOf(id: string): EpisodeState {
    void this.tick;
    return this.manager.stateOf(id);
  }
  isDownloaded(id: string): boolean {
    void this.tick;
    return this.manager.isDownloaded(id);
  }
  progressOf(id: string) {
    void this.tick;
    return this.manager.progress(id);
  }
  file = (id: string): Promise<File | null> => episodeFile(id);

  // Pages hold these objects in $state; IndexedDB cannot clone a reactive proxy (DataCloneError),
  // so every page object is unwrapped to plain data before it reaches the manager.
  start = async (ep: EpisodeDetail, opts: StartOptions) => {
    if (!canSaveFiles()) throw new DownloadError("unsupported", UNSUPPORTED_MESSAGE);
    return this.manager.start(
      $state.snapshot(ep) as EpisodeDetail,
      $state.snapshot(opts) as StartOptions,
    );
  };
  retry = (id: string) => this.manager.retry(id);
  cancel = (id: string) => this.manager.cancel(id);
  remove = (id: string) => this.manager.remove(id);
  removeAll = () => this.manager.removeAll();
  markGone = (id: string) => this.manager.markGone(id);
  updateSnapshot = (ep: EpisodeDetail, showTitle: string, coverHash: string | null) =>
    this.manager.updateSnapshot($state.snapshot(ep) as EpisodeDetail, showTitle, coverHash);
  markFinished = (id: string) => this.manager.markFinished(id);
  clearFinished = (id: string) => this.manager.clearFinished(id);
  sweepFinished = () => this.manager.sweepFinished();
  setWifiOnly = (v: boolean) => this.manager.setWifiOnly(v);
  setRemoveFinished = (v: RemoveFinishedSetting) => this.manager.setRemoveFinished(v);
}

export const episodeDownloads = new EpisodeDownloadsStore();
