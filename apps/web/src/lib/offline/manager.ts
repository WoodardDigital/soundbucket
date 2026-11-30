/**
 * Download manager: one state model for Background Fetch and the foreground downloader. The class is
 * plain TypeScript with injected dependencies; `downloads.svelte.ts` wraps it in a reactive store.
 */
import type { ItemDetail } from "@soundbucket/api";
import { coverUrl } from "../api/client";
import { BG_BATCH_SIZE, batchFiles, bgId, nextBatch, parseBgId } from "./bgfetch-sw";
import {
  DownloadError,
  downloadFile,
  type FgDeps,
  type NetworkInfo,
  networkGate,
} from "./foreground";
import {
  type DownloadRecord,
  type DownloadVia,
  deleteDownload,
  getDownload,
  getMeta,
  listDownloads,
  putDownload,
  setMeta,
  updateDownload,
} from "./idb";

export interface BgRegistrationLike {
  id: string;
  downloaded: number;
  downloadTotal: number;
  abort(): Promise<boolean>;
  addEventListener(type: "progress", cb: () => void): void;
}

export interface BgApiLike {
  fetch(
    id: string,
    requests: Request[],
    opts: {
      title: string;
      icons?: { src: string; sizes?: string; type?: string }[];
      downloadTotal: number;
    },
  ): Promise<BgRegistrationLike>;
  get(id: string): Promise<BgRegistrationLike | undefined>;
}

export interface ManagerDeps {
  fg: FgDeps;
  /** The Background Fetch API of an active service worker registration, or null when unsupported. */
  bgApi(): Promise<BgApiLike | null>;
  storageEstimate(): Promise<{ usage?: number; quota?: number }>;
  persist(): Promise<boolean>;
  persisted(): Promise<boolean>;
  connection(): NetworkInfo | undefined;
  removeItemFiles(itemId: string): Promise<void>;
  removeAllFiles(): Promise<void>;
  prefetchCovers(detail: ItemDetail): Promise<void>;
  wakeLock?: { acquire(): Promise<() => void> };
  now(): number;
  origin?: string;
}

export type ManagerListener = () => void;

export interface Progress {
  bytesDone: number;
  bytesTotal: number;
}

/** Path choice: Background Fetch where supported, else the foreground downloader. */
export function pickPath(bgAvailable: boolean): DownloadVia {
  return bgAvailable ? "bgfetch" : "foreground";
}

export class DownloadManager {
  private userId: string | null = null;
  private recs = new Map<string, DownloadRecord>();
  private live = new Map<string, number>(); // in-flight byte progress by item
  private fgAbort = new Map<string, AbortController>();
  private fgRunning: string | null = null;
  private bgStarting = false;
  private listeners = new Set<ManagerListener>();
  private _wifiOnly = true;
  private _persisted: boolean | null = null;
  private pumping = false;
  private pumpAgain = false;

  constructor(private readonly deps: ManagerDeps) {}

  onChange(cb: ManagerListener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  private emit(): void {
    for (const l of this.listeners) l();
  }

  get wifiOnly(): boolean {
    return this._wifiOnly;
  }
  get persisted(): boolean | null {
    return this._persisted;
  }

  list(): DownloadRecord[] {
    return [...this.recs.values()].sort((a, b) => a.addedAt - b.addedAt);
  }
  get(itemId: string): DownloadRecord | undefined {
    return this.recs.get(itemId);
  }
  isDownloaded(itemId: string): boolean {
    return this.recs.get(itemId)?.status === "complete";
  }
  progress(itemId: string): Progress | null {
    const r = this.recs.get(itemId);
    if (!r) return null;
    const done = r.files.reduce((s, f) => s + (f.done ? f.size : f.bytesDone), 0);
    return { bytesDone: Math.max(done, this.live.get(itemId) ?? 0), bytesTotal: r.bytesTotal };
  }
  totalBytes(): number {
    return this.list()
      .filter((r) => r.status === "complete")
      .reduce((s, r) => s + r.bytesTotal, 0);
  }

  /** Load this user's records from IndexedDB, fix up interrupted ones, and start whatever is waiting. */
  async load(userId: string): Promise<void> {
    this.userId = userId;
    this._wifiOnly = (await getMeta<boolean>("wifiOnly")) ?? true;
    this._persisted = (await getMeta<boolean>("persisted")) ?? null;
    this.recs = new Map((await listDownloads(userId)).map((r) => [r.itemId, r]));
    this.live.clear();
    await this.reconcile();
  }

  unload(): void {
    this.userId = null;
    this.recs.clear();
    this.live.clear();
    for (const c of this.fgAbort.values()) c.abort();
    this.fgAbort.clear();
    this.emit();
  }

  async setWifiOnly(v: boolean): Promise<void> {
    this._wifiOnly = v;
    await setMeta("wifiOnly", v);
    this.emit();
    void this.pump();
  }

  async refreshPersisted(): Promise<void> {
    this._persisted = await this.deps.persisted();
    this.emit();
  }

  /**
   * Re-read IndexedDB (the worker writes there while the app is closed), attach to live Background
   * Fetch registrations, and requeue anything whose runner is gone.
   */
  async reconcile(): Promise<void> {
    if (!this.userId) return;
    const userId = this.userId;
    const fresh = await listDownloads(userId);
    const bg = await this.deps.bgApi();
    for (const r of fresh) {
      if (r.status === "downloading" && r.via === "bgfetch") {
        const reg = bg && r.bgId ? await bg.get(r.bgId).catch(() => undefined) : undefined;
        if (reg) this.attachProgress(r, reg);
        else await this.requeueForeground(r);
      } else if (
        r.status === "downloading" &&
        r.via === "foreground" &&
        this.fgRunning !== r.itemId
      ) {
        r.status = "queued";
        await putDownload(r);
      }
    }
    this.recs = new Map((await listDownloads(userId)).map((r) => [r.itemId, r]));
    this.emit();
    void this.pump();
  }

  private async requeueForeground(r: DownloadRecord): Promise<void> {
    await updateDownload(r.userId, r.itemId, (d) => {
      d.status = "queued";
      d.via = "foreground";
      delete d.bgId;
    });
  }

  private attachProgress(rec: DownloadRecord, reg: BgRegistrationLike): void {
    const done = rec.files.filter((f) => f.done).reduce((s, f) => s + f.size, 0);
    reg.addEventListener("progress", () => {
      this.live.set(rec.itemId, done + reg.downloaded);
      this.emit();
    });
  }

  private async refreshRecord(itemId: string): Promise<DownloadRecord | undefined> {
    if (!this.userId) return undefined;
    const r = await getDownload(this.userId, itemId);
    if (r) this.recs.set(itemId, r);
    else this.recs.delete(itemId);
    this.emit();
    return r;
  }

  /** Start (or restart) downloading a book. Throws DownloadError("quota") when it will not fit. */
  async start(detail: ItemDetail): Promise<void> {
    if (!this.userId) throw new Error("not signed in");
    const existing = this.recs.get(detail.id);
    if (existing && (existing.status === "complete" || existing.status === "downloading")) return;
    const bytesTotal = detail.files.reduce((s, f) => s + f.size, 0);
    const est = await this.deps.storageEstimate();
    if (est.quota !== undefined && est.usage !== undefined) {
      const alreadyHave = existing
        ? existing.files.reduce((s, f) => s + (f.done ? f.size : 0), 0)
        : 0;
      if (est.quota - est.usage < bytesTotal - alreadyHave) {
        throw new DownloadError("quota", "Not enough space");
      }
    }
    if (!(await getMeta<boolean>("persistAsked"))) {
      await setMeta("persistAsked", true);
      try {
        const ok = await this.deps.persist();
        await setMeta("persisted", ok);
        this._persisted = ok;
      } catch {
        // best effort
      }
    }
    const bg = await this.deps.bgApi();
    const rec: DownloadRecord = existing
      ? { ...existing, status: "queued", via: pickPath(!!bg), detail, bytesTotal }
      : {
          userId: this.userId,
          itemId: detail.id,
          status: "queued",
          via: pickPath(!!bg),
          files: detail.files.map((f) => ({
            fileId: f.id,
            size: f.size,
            bytesDone: 0,
            done: false,
          })),
          detail,
          bytesTotal,
          addedAt: this.deps.now(),
        };
    delete rec.error;
    delete rec.note;
    delete rec.bgId;
    await putDownload(rec);
    this.recs.set(rec.itemId, rec);
    this.emit();
    await this.pump();
  }

  async pause(itemId: string): Promise<void> {
    const rec = this.recs.get(itemId);
    if (rec?.via !== "foreground") return;
    this.fgAbort.get(itemId)?.abort();
    if (this.fgRunning !== itemId) {
      await updateDownload(rec.userId, itemId, (d) => {
        d.status = "paused";
        delete d.note;
      });
      await this.refreshRecord(itemId);
    }
  }

  async resume(itemId: string): Promise<void> {
    const rec = this.recs.get(itemId);
    if (!rec || rec.status === "complete" || rec.status === "downloading") return;
    const bg = rec.via === "bgfetch" ? await this.deps.bgApi() : null;
    await updateDownload(rec.userId, itemId, (d) => {
      d.status = "queued";
      // A bgfetch item that cannot continue there (worker could not start a batch) goes foreground.
      d.via = bg && rec.error === undefined ? "bgfetch" : "foreground";
      delete d.error;
      delete d.note;
    });
    await this.refreshRecord(itemId);
    await this.pump();
  }

  /** Cancel an active download (aborts the registration or the fetch) and keep finished files. */
  async cancel(itemId: string): Promise<void> {
    const rec = this.recs.get(itemId);
    if (!rec) return;
    if (rec.via === "bgfetch" && rec.bgId) {
      const bg = await this.deps.bgApi();
      const reg = bg ? await bg.get(rec.bgId).catch(() => undefined) : undefined;
      await reg?.abort().catch(() => false);
      // The worker's abort handler marks it paused/"Cancelled"; do it here too in case it did not run.
      await updateDownload(rec.userId, itemId, (d) => {
        if (d.status !== "complete") {
          d.status = "paused";
          d.note = "Cancelled";
          delete d.bgId;
        }
      });
    } else {
      this.fgAbort.get(itemId)?.abort();
      if (this.fgRunning !== itemId) {
        await updateDownload(rec.userId, itemId, (d) => {
          d.status = "paused";
          d.note = "Cancelled";
        });
      }
    }
    this.live.delete(itemId);
    await this.refreshRecord(itemId);
  }

  async remove(itemId: string): Promise<void> {
    const rec = this.recs.get(itemId);
    if (!rec) return;
    this.fgAbort.get(itemId)?.abort();
    if (rec.bgId) {
      const bg = await this.deps.bgApi();
      const reg = await bg?.get(rec.bgId).catch(() => undefined);
      await reg?.abort().catch(() => false);
    }
    await this.deps.removeItemFiles(itemId);
    await deleteDownload(rec.userId, itemId);
    this.recs.delete(itemId);
    this.live.delete(itemId);
    this.emit();
  }

  async removeAll(): Promise<void> {
    for (const r of this.list()) await this.remove(r.itemId);
    await this.deps.removeAllFiles();
    this.emit();
  }

  /** Mark a downloaded book as gone from the server (kept, playable offline). */
  async markGone(itemId: string): Promise<void> {
    const rec = this.recs.get(itemId);
    if (!rec || rec.gone) return;
    await updateDownload(rec.userId, itemId, (d) => {
      d.gone = true;
    });
    await this.refreshRecord(itemId);
  }

  /** Replace the stored detail snapshot (bookmarks changed). */
  async updateDetail(detail: ItemDetail): Promise<void> {
    const rec = this.recs.get(detail.id);
    if (!rec) return;
    await updateDownload(rec.userId, detail.id, (d) => {
      d.detail = detail;
    });
    await this.refreshRecord(detail.id);
  }

  // ---- scheduler -----------------------------------------------------------------------------

  /** Start whatever can start: at most one registration and one foreground download at a time. */
  async pump(): Promise<void> {
    if (!this.userId) return;
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        await this.pumpOnce();
      } while (this.pumpAgain);
    } finally {
      this.pumping = false;
    }
  }

  private async pumpOnce(): Promise<void> {
    const gate = networkGate(this._wifiOnly, this.deps.connection());
    const queued = this.list().filter((r) => r.status === "queued");
    if (queued.length === 0) return;
    if (gate !== "ok") {
      const note = gate === "savedata" ? "Paused (Data Saver)" : "Waiting for Wi-Fi";
      for (const r of queued) {
        if (r.note !== note) {
          await updateDownload(r.userId, r.itemId, (d) => {
            d.note = note;
          });
          await this.refreshRecord(r.itemId);
        }
      }
      return;
    }
    for (const r of queued) {
      if (r.note === "Waiting for Wi-Fi" || r.note === "Paused (Data Saver)") {
        await updateDownload(r.userId, r.itemId, (d) => {
          delete d.note;
        });
        await this.refreshRecord(r.itemId);
      }
    }
    const anyBgActive = this.list().some((r) => r.via === "bgfetch" && r.status === "downloading");
    if (!anyBgActive && !this.bgStarting) {
      const next = this.list().find((r) => r.status === "queued" && r.via === "bgfetch");
      if (next) await this.startBackground(next);
    }
    if (this.fgRunning === null) {
      const next = this.list().find((r) => r.status === "queued" && r.via === "foreground");
      if (next) void this.runForeground(next);
    }
  }

  private async startBackground(rec: DownloadRecord): Promise<void> {
    this.bgStarting = true;
    try {
      const bg = await this.deps.bgApi();
      if (!bg) return void (await this.toForeground(rec));
      const batch = nextBatch(rec.files);
      if (batch < 0) return;
      const files = batchFiles(rec.files, batch).filter((f) => !f.done);
      const id = bgId(rec.userId, rec.itemId, batch);
      const origin = this.deps.origin ?? "";
      const requests = files.map((f) => {
        const path = rec.detail.files.find((x) => x.id === f.fileId)?.downloadPath ?? "";
        return new Request(`${origin}${path}?bg=1`, { method: "GET", credentials: "same-origin" });
      });
      const thumb = coverUrl(rec.detail.id, rec.detail.coverHash, "thumb");
      await updateDownload(rec.userId, rec.itemId, (d) => {
        d.status = "downloading";
        d.bgId = id;
      });
      try {
        const reg = await bg.fetch(id, requests, {
          title: rec.detail.title,
          icons: thumb ? [{ src: thumb, sizes: "240x240", type: "image/jpeg" }] : undefined,
          downloadTotal: files.reduce((s, f) => s + f.size, 0),
        });
        const r = await this.refreshRecord(rec.itemId);
        if (r) this.attachProgress(r, reg);
      } catch {
        // Refused (TypeError, quota ...): fall back to the foreground path.
        await this.toForeground(rec);
      }
    } finally {
      this.bgStarting = false;
      await this.refreshRecord(rec.itemId);
    }
  }

  private async toForeground(rec: DownloadRecord): Promise<void> {
    await updateDownload(rec.userId, rec.itemId, (d) => {
      d.via = "foreground";
      d.status = "queued";
      delete d.bgId;
    });
    await this.refreshRecord(rec.itemId);
    this.pumpAgain = true;
  }

  private async runForeground(rec: DownloadRecord): Promise<void> {
    const { userId, itemId } = rec;
    this.fgRunning = itemId;
    const ctl = new AbortController();
    this.fgAbort.set(itemId, ctl);
    let release: (() => void) | null = null;
    try {
      release = (await this.deps.wakeLock?.acquire().catch(() => null)) ?? null;
    } catch {
      release = null;
    }
    await updateDownload(userId, itemId, (d) => {
      d.status = "downloading";
      d.via = "foreground";
      delete d.error;
      delete d.note;
    });
    await this.refreshRecord(itemId);
    let lastEmit = 0;
    try {
      for (const file of rec.files) {
        const cur = this.recs.get(itemId);
        const f = cur?.files.find((x) => x.fileId === file.fileId);
        if (!cur || !f || f.done) continue;
        const dl = cur.detail.files.find((x) => x.id === f.fileId);
        const url = `${this.deps.origin ?? ""}${dl?.downloadPath ?? ""}`;
        const base = cur.files.filter((x) => x.done).reduce((s, x) => s + x.size, 0);
        let etag = f.etag;
        await downloadFile(this.deps.fg, {
          itemId,
          file: f,
          url,
          signal: ctl.signal,
          onEtag: (e) => {
            etag = e;
          },
          onBytes: (n) => {
            const t = this.deps.now();
            this.live.set(itemId, base + n);
            if (t - lastEmit >= 250) {
              lastEmit = t;
              this.emit();
            }
          },
        });
        await updateDownload(userId, itemId, (d) => {
          const x = d.files.find((y) => y.fileId === f.fileId);
          if (x) {
            x.done = true;
            x.bytesDone = x.size;
            if (etag) x.etag = etag;
          }
        });
        await this.refreshRecord(itemId);
      }
      await updateDownload(userId, itemId, (d) => {
        d.status = "complete";
        delete d.error;
        delete d.note;
      });
      this.live.delete(itemId);
      const done = await this.refreshRecord(itemId);
      if (done) await this.deps.prefetchCovers(done.detail).catch(() => undefined);
    } catch (err) {
      const e =
        err instanceof DownloadError
          ? err
          : new DownloadError("server", "Download failed, tap to retry");
      await this.failForeground(rec, e, ctl.signal.aborted);
    } finally {
      release?.();
      this.fgAbort.delete(itemId);
      this.fgRunning = null;
      await this.refreshRecord(itemId);
      void this.pump();
    }
  }

  private async failForeground(
    rec: DownloadRecord,
    e: DownloadError,
    aborted: boolean,
  ): Promise<void> {
    const still = this.recs.has(rec.itemId);
    if (!still) return; // removed
    await updateDownload(rec.userId, rec.itemId, (d) => {
      if (aborted || e.kind === "aborted") {
        d.status = "paused";
        delete d.note;
        return;
      }
      d.status = "error";
      d.error = e.message;
      if (e.kind === "gone") d.gone = true;
    });
  }

  /** Download state for a book detail button. */
  stateOf(itemId: string): "none" | "queued" | "downloading" | "paused" | "error" | "complete" {
    return this.recs.get(itemId)?.status ?? "none";
  }

  static readonly BG_BATCH_SIZE = BG_BATCH_SIZE;
  static parseBgId = parseBgId;
}
