/** Reactive wrapper around MusicDownloadManager with the real browser dependencies. */
import type { AlbumDetail, PlaylistDetail, TrackSummary } from "@soundbucket/api";
import { untrack } from "svelte";
import { musicCoverTargets, prefetchCoverList, schedulePinnedCoverReconcile } from "./covers";
import { DownloadError, type FgDeps } from "./foreground";
import type { MusicDownloadKind, MusicDownloadRecord } from "./idb";
import type { BgApiLike } from "./manager";
import { isStale, type MusicDetail, MusicDownloadManager } from "./music-downloads";
import {
  canSaveFiles,
  finalizeTrackPart,
  openTrackPart,
  removeAllTracks,
  removeTrack,
  removeTrackPart,
  trackFile,
  trackPartSize,
  UNSUPPORTED_MESSAGE,
} from "./opfs";
import { watchDownloadErrors } from "./report";

const fgDeps: FgDeps = {
  fetch: (...a) => fetch(...a),
  partSize: (_itemId, trackId) => trackPartSize(trackId),
  openPart: async (_itemId, trackId, append) => {
    const { writable } = await openTrackPart(trackId, append);
    return { writable };
  },
  finalize: (_itemId, trackId) => finalizeTrackPart(trackId),
  removePart: (_itemId, trackId) => removeTrackPart(trackId),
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
};

/** Background Fetch API of the active service worker registration, or null. */
async function realBgApi(): Promise<BgApiLike | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  if (!("BackgroundFetchManager" in self)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg?.active) return null;
  return (reg as unknown as { backgroundFetch?: BgApiLike }).backgroundFetch ?? null;
}

type Status = "none" | "queued" | "downloading" | "paused" | "error" | "complete";

class MusicDownloadsStore {
  records = $state<MusicDownloadRecord[]>([]);
  /** Bumped on every change so derived reads re-run. */
  tick = $state(0);
  ready = $state(false);
  wifiOnly = $state(true);
  error = $state<string | null>(null);
  private index = $state<Set<string>>(new Set());

  readonly manager: MusicDownloadManager;

  constructor() {
    this.manager = new MusicDownloadManager({
      fg: fgDeps,
      bgApi: realBgApi,
      storageEstimate: async () => (await navigator.storage?.estimate?.()) ?? {},
      persist: async () => (await navigator.storage?.persist?.()) ?? false,
      connection: () =>
        (navigator as unknown as { connection?: { type?: string; saveData?: boolean } }).connection,
      trackSize: async (id) => (await trackFile(id))?.size ?? null,
      removeTracks: async (ids) => {
        for (const id of ids) await removeTrack(id);
        schedulePinnedCoverReconcile();
      },
      removeAllTracks: async () => {
        await removeAllTracks();
        schedulePinnedCoverReconcile();
      },
      prefetchCovers: async (rec) => {
        const t = musicCoverTargets(rec.kind, rec.snapshot as never);
        await prefetchCoverList(t.items, t.sizes);
      },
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
      origin: typeof location === "undefined" ? "" : location.origin,
    });
    this.manager.onChange(() => this.sync());
  }

  private readonly errorWatch = watchDownloadErrors<MusicDownloadRecord>(
    (r) => `${r.kind}:${r.targetId}`,
    (r) => r.kind,
  );

  private sync(): void {
    const list = this.manager.list();
    this.errorWatch.check(list);
    this.records = list;
    this.wifiOnly = this.manager.wifiOnly;
    this.index = this.manager.trackIndex();
    this.tick = untrack(() => this.tick) + 1;
  }

  async init(userId: string): Promise<void> {
    try {
      await this.manager.load(userId);
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : "Music downloads unavailable";
    }
    this.ready = true;
    this.sync();
  }

  reset(): void {
    this.manager.unload();
    this.errorWatch.reset();
    this.records = [];
    this.index = new Set();
    this.ready = false;
  }

  get completed(): MusicDownloadRecord[] {
    return this.records.filter((r) => r.status === "complete");
  }
  get active(): MusicDownloadRecord[] {
    return this.records.filter((r) => r.status !== "complete");
  }
  get totalBytes(): number {
    void this.tick;
    return this.manager.totalBytes();
  }
  get uniqueTrackCount(): number {
    return this.index.size;
  }

  recordOf(kind: MusicDownloadKind, id: string): MusicDownloadRecord | undefined {
    void this.tick;
    return this.manager.get(kind, id);
  }
  statusOf(kind: MusicDownloadKind, id: string): Status {
    void this.tick;
    return this.manager.stateOf(kind, id);
  }
  isDownloaded(kind: MusicDownloadKind, id: string): boolean {
    void this.tick;
    return this.manager.isDownloaded(kind, id);
  }
  progressOf(kind: MusicDownloadKind, id: string) {
    void this.tick;
    const p = this.manager.progress(kind, id) ?? {
      bytesDone: 0,
      bytesTotal: 0,
      tracksDone: 0,
      tracksTotal: 0,
    };
    return {
      ...p,
      pct: p.bytesTotal > 0 ? Math.min(100, Math.round((p.bytesDone / p.bytesTotal) * 100)) : 0,
    };
  }
  skippedCount(kind: MusicDownloadKind, id: string): number {
    return this.recordOf(kind, id)?.skipped ?? 0;
  }
  isStale(kind: MusicDownloadKind, fresh: MusicDetail): boolean {
    const rec = this.recordOf(kind, fresh.id);
    return !!rec && rec.status === "complete" && isStale(rec, fresh);
  }

  /** Sync: is a finished copy of the track on this phone (reactive). */
  isTrackDownloaded(trackId: string): boolean {
    return this.index.has(trackId);
  }
  trackFile = (trackId: string): Promise<File | null> => trackFile(trackId);
  /** The virtual "Downloaded" playlist. */
  downloadedTracks(): TrackSummary[] {
    void this.tick;
    return this.manager.downloadedTracks();
  }
  downloadedAlbums(): AlbumDetail[] {
    return this.completed.filter((r) => r.kind === "album").map((r) => r.snapshot as AlbumDetail);
  }
  downloadedPlaylists(): PlaylistDetail[] {
    return this.completed
      .filter((r) => r.kind === "playlist")
      .map((r) => r.snapshot as PlaylistDetail);
  }

  // Pages hold these objects in $state; IndexedDB cannot clone a reactive proxy (DataCloneError),
  // so every page object is unwrapped to plain data before it reaches the manager.
  start = async (kind: MusicDownloadKind, detail: MusicDetail) => {
    if (!canSaveFiles()) throw new DownloadError("unsupported", UNSUPPORTED_MESSAGE);
    return this.manager.start(kind, $state.snapshot(detail) as MusicDetail);
  };
  cancel = (kind: MusicDownloadKind, id: string) => this.manager.cancel(kind, id);
  pause = (kind: MusicDownloadKind, id: string) => this.manager.pause(kind, id);
  resume = (kind: MusicDownloadKind, id: string) => this.manager.resume(kind, id);
  remove = (kind: MusicDownloadKind, id: string) => this.manager.remove(kind, id);
  removeAll = () => this.manager.removeAll();
  update = (kind: MusicDownloadKind, fresh: MusicDetail) =>
    this.manager.update(kind, $state.snapshot(fresh) as MusicDetail);
  markGone = (kind: MusicDownloadKind, id: string) => this.manager.markGone(kind, id);
  setWifiOnly = (v: boolean) => this.manager.setWifiOnly(v);
}

export const musicDownloads = new MusicDownloadsStore();
