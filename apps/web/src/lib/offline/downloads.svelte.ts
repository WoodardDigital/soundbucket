/** Reactive wrapper around DownloadManager with the real browser dependencies. */
import type { ItemDetail } from "@soundbucket/api";
import { untrack } from "svelte";
import { prefetchCovers, schedulePinnedCoverReconcile } from "./covers";
import { DownloadError, type FgDeps } from "./foreground";
import type { DownloadRecord } from "./idb";
import { type BgApiLike, DownloadManager } from "./manager";
import {
  canSaveFiles,
  fileSize,
  finalizePart,
  openPartWritable,
  opfsSupported,
  partName,
  removeAllBooks,
  removeItemDir,
  removePart,
  UNSUPPORTED_MESSAGE,
} from "./opfs";
import { watchDownloadErrors } from "./report";

const fgDeps: FgDeps = {
  fetch: (...a) => fetch(...a),
  partSize: async (itemId, fileId) => (await fileSize(itemId, partName(fileId))) ?? 0,
  openPart: async (itemId, fileId, append) => {
    const { writable } = await openPartWritable(itemId, fileId, append);
    return { writable };
  },
  finalize: finalizePart,
  removePart,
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
export async function realBgApi(): Promise<BgApiLike | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  if (!("BackgroundFetchManager" in self)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg?.active) return null;
  const bf = (reg as unknown as { backgroundFetch?: BgApiLike }).backgroundFetch;
  return bf ?? null;
}

class DownloadsStore {
  records = $state<DownloadRecord[]>([]);
  /** Bumped on every progress tick so derived progress re-reads. */
  tick = $state(0);
  wifiOnly = $state(true);
  persisted = $state<boolean | null>(null);
  bgSupported = $state(false);
  storage = $state<{ usage: number; quota: number } | null>(null);
  ready = $state(false);
  error = $state<string | null>(null);

  readonly manager: DownloadManager;

  constructor() {
    this.manager = new DownloadManager({
      fg: fgDeps,
      bgApi: realBgApi,
      storageEstimate: async () => (await navigator.storage?.estimate?.()) ?? {},
      persist: async () => (await navigator.storage?.persist?.()) ?? false,
      persisted: async () => (await navigator.storage?.persisted?.()) ?? false,
      connection: () =>
        (navigator as unknown as { connection?: { type?: string; saveData?: boolean } }).connection,
      // a removed download's covers leave the pinned cache (unless another download uses them)
      removeItemFiles: async (id) => {
        await removeItemDir(id);
        schedulePinnedCoverReconcile();
      },
      removeAllFiles: async () => {
        await removeAllBooks();
        schedulePinnedCoverReconcile();
      },
      prefetchCovers: (d: ItemDetail) => prefetchCovers(d),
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

  private readonly errorWatch = watchDownloadErrors<DownloadRecord>(
    (r) => r.itemId,
    () => "book",
  );

  private sync(): void {
    const list = this.manager.list();
    this.errorWatch.check(list);
    this.records = list;
    this.wifiOnly = this.manager.wifiOnly;
    this.persisted = this.manager.persisted;
    this.tick = untrack(() => this.tick) + 1;
  }

  /** Load the signed-in user's downloads and reconcile with Background Fetch. Call after sign-in and on app start. */
  async init(userId: string): Promise<void> {
    try {
      this.bgSupported = "BackgroundFetchManager" in self;
      await this.manager.load(userId);
      await this.refreshStorage();
      this.ready = true;
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : "Downloads unavailable";
      this.ready = true;
    }
    this.sync();
  }

  reset(): void {
    this.manager.unload();
    this.errorWatch.reset();
    this.records = [];
    this.ready = false;
  }

  async refreshStorage(): Promise<void> {
    try {
      const e = await navigator.storage?.estimate?.();
      this.storage = e ? { usage: e.usage ?? 0, quota: e.quota ?? 0 } : null;
    } catch {
      this.storage = null;
    }
    await this.manager.refreshPersisted().catch(() => undefined);
  }

  get opfsAvailable(): boolean {
    return opfsSupported();
  }

  get completed(): DownloadRecord[] {
    return this.records.filter((r) => r.status === "complete");
  }
  /** Not finished and not removed: queued, downloading, paused, error. */
  get active(): DownloadRecord[] {
    return this.records.filter((r) => r.status !== "complete");
  }
  get totalBytes(): number {
    void this.tick;
    return this.completed.reduce((s, r) => s + r.bytesTotal, 0);
  }

  statusOf(itemId: string): "none" | "queued" | "downloading" | "paused" | "error" | "complete" {
    void this.tick;
    return this.manager.stateOf(itemId);
  }
  recordOf(itemId: string): DownloadRecord | undefined {
    void this.tick;
    return this.manager.get(itemId);
  }
  isDownloaded(itemId: string): boolean {
    void this.tick;
    return this.manager.isDownloaded(itemId);
  }
  /** Bytes done / total for an item, and the 0..100 percent. */
  progressOf(itemId: string): { bytesDone: number; bytesTotal: number; pct: number } {
    void this.tick;
    const p = this.manager.progress(itemId) ?? { bytesDone: 0, bytesTotal: 0 };
    return {
      ...p,
      pct: p.bytesTotal > 0 ? Math.min(100, Math.round((p.bytesDone / p.bytesTotal) * 100)) : 0,
    };
  }

  // Pages hold these objects in $state; IndexedDB cannot clone a reactive proxy (DataCloneError),
  // so every page object is unwrapped to plain data before it reaches the manager.
  start = async (detail: ItemDetail) => {
    if (!canSaveFiles()) throw new DownloadError("unsupported", UNSUPPORTED_MESSAGE);
    return this.manager.start($state.snapshot(detail) as ItemDetail);
  };
  cancel = (itemId: string) => this.manager.cancel(itemId);
  pause = (itemId: string) => this.manager.pause(itemId);
  resume = (itemId: string) => this.manager.resume(itemId);
  remove = (itemId: string) => this.manager.remove(itemId);
  removeAll = () => this.manager.removeAll();
  setWifiOnly = (v: boolean) => this.manager.setWifiOnly(v);
}

export const downloads = new DownloadsStore();
