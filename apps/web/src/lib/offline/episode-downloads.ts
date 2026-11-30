/**
 * Offline podcast episodes (4b.7). Framework-free and fully injected, like the book and music managers.
 * One OPFS file per episode (`episodes/<id>`), always fetched same-origin through
 * `/api/episodes/:id/fetch?dl=1` (`&bg=1` for Background Fetch, `&audio=1` for the extracted audio of a
 * video episode), never from the publisher.
 */
import type { EpisodeAudioState, EpisodeDetail } from "@soundbucket/api";
import {
  backoffMs,
  DownloadError,
  MAX_TRIES,
  type NetworkInfo,
  networkGate,
  planResume,
} from "./foreground";
import {
  type DownloadVia,
  deleteEpisodeDownload,
  type EpisodeDownloadRecord,
  getMeta,
  listEpisodeDownloads,
  putEpisodeDownload,
  setMeta,
  updateEpisodeDownload,
} from "./idb";
import type { BgApiLike } from "./manager";
import { isQuotaError, type WritableLike } from "./opfs";

export const PREPARE_POLL_MS = 2000;
export const PREPARE_MAX_MS = 10 * 60_000;
export const AUDIO_UNSUPPORTED = "Audio can't be extracted. Stream it instead.";
export const PREPARE_FAILED = "Couldn't prepare audio";

export type EpisodeState =
  | "none"
  | "preparing"
  | "queued"
  | "downloading"
  | "paused"
  | "error"
  | "complete";

export type RemoveFinishedSetting = "never" | "now" | "1d" | "7d";
export const REMOVE_FINISHED_KEY = "podcastRemoveFinished";
export const REMOVE_FINISHED_OPTIONS: { value: RemoveFinishedSetting; label: string }[] = [
  { value: "never", label: "Never" },
  { value: "now", label: "Right after finishing" },
  { value: "1d", label: "1 day after finishing" },
  { value: "7d", label: "7 days after finishing" },
];

const DAY = 86_400_000;
const REMOVE_AFTER_MS: Record<RemoveFinishedSetting, number | null> = {
  never: null,
  now: 0,
  "1d": DAY,
  "7d": 7 * DAY,
};

/** Which completed records the "remove finished episodes" sweep should delete now. Pure. */
export function finishedToRemove(
  recs: EpisodeDownloadRecord[],
  setting: RemoveFinishedSetting,
  now: number,
): string[] {
  const after = REMOVE_AFTER_MS[setting];
  if (after === null) return [];
  return recs
    .filter((r) => r.status === "complete" && r.finishedAt !== undefined)
    .filter((r) => now - (r.finishedAt as number) >= after)
    .map((r) => r.episodeId);
}

export function episodeFetchPath(episodeId: string, opts: { bg?: boolean; audio?: boolean } = {}) {
  const q = [opts.bg ? "bg=1" : "dl=1", ...(opts.audio ? ["audio=1"] : [])];
  return `/api/episodes/${encodeURIComponent(episodeId)}/fetch?${q.join("&")}`;
}

/** `dl:<userId>:ep:<episodeId>:<n>`. Book and music ids have a different shape, so parsers never collide. */
export function bgIdEpisode(userId: string, episodeId: string, n = 0): string {
  return `dl:${userId}:ep:${episodeId}:${n}`;
}
export function parseBgIdEpisode(
  id: string,
): { userId: string; episodeId: string; n: number } | null {
  const m = /^dl:([^:]+):ep:([^:]+):(\d+)$/.exec(id);
  return m ? { userId: m[1] as string, episodeId: m[2] as string, n: Number(m[3]) } : null;
}
export function episodeIdFromUrl(url: string): string | null {
  const m = /^\/api\/episodes\/([^/]+)\/fetch$/.exec(new URL(url, "https://x.invalid").pathname);
  return m ? decodeURIComponent(m[1] as string) : null;
}

/** Snapshot older than this is refreshed when online. */
export const SNAPSHOT_STALE_MS = 24 * 3600_000;
export function snapshotStale(rec: EpisodeDownloadRecord, now: number): boolean {
  return now - (rec.refreshedAt ?? rec.addedAt) > SNAPSHOT_STALE_MS;
}

export interface EpisodeDeps {
  fetch: typeof fetch;
  partSize(episodeId: string): Promise<number>;
  openPart(episodeId: string, append: boolean): Promise<{ writable: WritableLike }>;
  finalize(episodeId: string): Promise<void>;
  removePart(episodeId: string): Promise<void>;
  removeFile(episodeId: string): Promise<void>;
  removeAllFiles(): Promise<void>;
  prepareAudio(episodeId: string): Promise<EpisodeAudioState>;
  audioState(episodeId: string): Promise<EpisodeAudioState>;
  bgApi(): Promise<BgApiLike | null>;
  storageEstimate(): Promise<{ usage?: number; quota?: number }>;
  persist(): Promise<boolean>;
  connection(): NetworkInfo | undefined;
  prefetchCovers(rec: EpisodeDownloadRecord): Promise<void>;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  wakeLock?: { acquire(): Promise<() => void> };
  now(): number;
  online?(): boolean;
}

export interface StartOptions {
  showTitle: string;
  coverHash: string | null;
  /** The show keeps video: download the original instead of extracting audio. */
  keepVideo?: boolean;
  auto?: boolean;
}

/** Error code the audio endpoint answers when the codec can't be remuxed. */
export function isUnsupportedAudio(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  return !!e && (e.code === "audio_extract_failed" || e.code === "unsupported_audio_codec");
}

export class EpisodeDownloadManager {
  private userId: string | null = null;
  private recs = new Map<string, EpisodeDownloadRecord>();
  private live = new Map<string, number>();
  private aborts = new Map<string, AbortController>();
  private queue: string[] = [];
  private running = false;
  private listeners = new Set<() => void>();
  private _wifiOnly = true;
  private _removeFinished: RemoveFinishedSetting = "never";

  constructor(private readonly deps: EpisodeDeps) {}

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  private emit(): void {
    for (const l of this.listeners) l();
  }

  get wifiOnly(): boolean {
    return this._wifiOnly;
  }
  async setWifiOnly(v: boolean): Promise<void> {
    this._wifiOnly = v;
    await setMeta("wifiOnly", v);
    this.emit();
  }
  get removeFinished(): RemoveFinishedSetting {
    return this._removeFinished;
  }
  async setRemoveFinished(v: RemoveFinishedSetting): Promise<void> {
    this._removeFinished = v;
    await setMeta(REMOVE_FINISHED_KEY, v);
    this.emit();
  }

  async load(userId: string): Promise<void> {
    this.userId = userId;
    this._wifiOnly = (await getMeta<boolean>("wifiOnly")) ?? true;
    this._removeFinished =
      (await getMeta<RemoveFinishedSetting>(REMOVE_FINISHED_KEY)) ?? this._removeFinished;
    const list = await listEpisodeDownloads(userId);
    this.recs = new Map(list.map((r) => [r.episodeId, r]));
    // A foreground download that was running when the page died resumes from its `.part`.
    for (const r of list) {
      if (r.via === "foreground" && (r.status === "downloading" || r.status === "queued")) {
        await updateEpisodeDownload(userId, r.episodeId, (d) => {
          d.status = "queued";
        });
        this.queue.push(r.episodeId);
      } else if (r.status === "preparing") {
        this.queue.push(r.episodeId);
      }
    }
    this.recs = new Map((await listEpisodeDownloads(userId)).map((r) => [r.episodeId, r] as const));
    this.emit();
    void this.pump();
  }

  unload(): void {
    for (const a of this.aborts.values()) a.abort();
    this.aborts.clear();
    this.recs.clear();
    this.queue = [];
    this.userId = null;
    this.emit();
  }

  list(): EpisodeDownloadRecord[] {
    return [...this.recs.values()];
  }
  get(id: string): EpisodeDownloadRecord | undefined {
    return this.recs.get(id);
  }
  isDownloaded(id: string): boolean {
    return this.recs.get(id)?.status === "complete";
  }
  stateOf(id: string): EpisodeState {
    const r = this.recs.get(id);
    return r ? r.status : "none";
  }
  progress(id: string): { bytesDone: number; bytesTotal: number; pct: number } {
    const r = this.recs.get(id);
    if (!r) return { bytesDone: 0, bytesTotal: 0, pct: 0 };
    const done = r.status === "complete" ? r.file.size : (this.live.get(id) ?? r.file.bytesDone);
    const total = r.file.size || r.bytesTotal;
    return {
      bytesDone: done,
      bytesTotal: total,
      pct: total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0,
    };
  }
  totalBytes(): number {
    return this.list().reduce((s, r) => s + (r.status === "complete" ? r.file.size : 0), 0);
  }
  autoCount(): number {
    return this.list().filter((r) => r.auto && r.status === "complete").length;
  }

  private async refresh(id: string): Promise<EpisodeDownloadRecord | undefined> {
    if (!this.userId) return undefined;
    const rows = await listEpisodeDownloads(this.userId);
    const r = rows.find((x) => x.episodeId === id);
    if (r) this.recs.set(id, r);
    else this.recs.delete(id);
    this.emit();
    return r;
  }

  /** Start (or restart) one episode. Throws DownloadError("quota") when it will not fit. */
  async start(ep: EpisodeDetail, opts: StartOptions): Promise<void> {
    if (!this.userId) throw new Error("not signed in");
    const existing = this.recs.get(ep.id);
    if (existing && (existing.status === "complete" || existing.status === "downloading")) return;
    const size = ep.enclosureSize ?? existing?.file.size ?? 0;
    const est = await this.deps.storageEstimate();
    if (est.quota !== undefined && est.usage !== undefined && size > 0) {
      if (est.quota - est.usage < size) throw new DownloadError("quota", "Not enough space");
    }
    if (!(await getMeta<boolean>("persistAsked"))) {
      await setMeta("persistAsked", true);
      try {
        await setMeta("persisted", await this.deps.persist());
      } catch {
        // best effort
      }
    }
    const needsAudio = ep.mediaKind === "video" && !opts.keepVideo;
    const rec: EpisodeDownloadRecord = {
      userId: this.userId,
      episodeId: ep.id,
      status: needsAudio ? "preparing" : "queued",
      via: "foreground",
      file: {
        size,
        bytesDone: existing?.file.bytesDone ?? 0,
        done: false,
        etag: existing?.file.etag,
      },
      snapshot: { episode: ep, showTitle: opts.showTitle, coverHash: opts.coverHash },
      bytesTotal: size,
      audioOnly: ep.mediaKind === "audio" || !opts.keepVideo,
      auto: opts.auto ?? existing?.auto ?? false,
      addedAt: this.deps.now(),
    };
    await putEpisodeDownload(rec);
    this.recs.set(ep.id, rec);
    if (!this.queue.includes(ep.id)) this.queue.push(ep.id);
    this.emit();
    await this.pump();
  }

  async retry(id: string): Promise<void> {
    const r = this.recs.get(id);
    if (!r || r.status === "complete") return;
    await this.start(r.snapshot.episode, {
      showTitle: r.snapshot.showTitle,
      coverHash: r.snapshot.coverHash,
      keepVideo: !r.audioOnly,
      auto: r.auto,
    });
  }

  async cancel(id: string): Promise<void> {
    this.aborts.get(id)?.abort();
    this.queue = this.queue.filter((x) => x !== id);
    const r = this.recs.get(id);
    if (!r || !this.userId) return;
    if (r.bgId) {
      const bg = await this.deps.bgApi();
      const reg = bg ? await bg.get(r.bgId).catch(() => undefined) : undefined;
      await reg?.abort().catch(() => false);
    }
    if (r.status !== "complete") {
      await updateEpisodeDownload(this.userId, id, (d) => {
        d.status = "paused";
        d.note = "Cancelled";
        delete d.bgId;
      });
    }
    this.live.delete(id);
    await this.refresh(id);
  }

  async remove(id: string): Promise<void> {
    const r = this.recs.get(id);
    this.aborts.get(id)?.abort();
    this.queue = this.queue.filter((x) => x !== id);
    if (r?.bgId) {
      const bg = await this.deps.bgApi();
      const reg = bg ? await bg.get(r.bgId).catch(() => undefined) : undefined;
      await reg?.abort().catch(() => false);
    }
    await this.deps.removeFile(id);
    if (this.userId) await deleteEpisodeDownload(this.userId, id);
    this.recs.delete(id);
    this.live.delete(id);
    this.emit();
  }

  async removeAll(): Promise<void> {
    for (const id of [...this.recs.keys()]) {
      this.aborts.get(id)?.abort();
      if (this.userId) await deleteEpisodeDownload(this.userId, id);
    }
    await this.deps.removeAllFiles();
    this.recs.clear();
    this.queue = [];
    this.live.clear();
    this.emit();
  }

  /** A 404 on refresh: keep the copy playable, say so. */
  async markGone(id: string): Promise<void> {
    if (!this.userId) return;
    await updateEpisodeDownload(this.userId, id, (d) => {
      d.gone = true;
    });
    await this.refresh(id);
  }

  /** The player (or a sync result) reported the episode finished. Starts the removal clock once. */
  async markFinished(id: string): Promise<void> {
    const r = this.recs.get(id);
    if (!r || !this.userId || r.finishedAt !== undefined) return;
    await updateEpisodeDownload(this.userId, id, (d) => {
      d.finishedAt ??= this.deps.now();
    });
    await this.refresh(id);
    if (this._removeFinished === "now") await this.sweepFinished();
  }

  /** Progress was reset (marked unplayed): the clock stops. */
  async clearFinished(id: string): Promise<void> {
    const r = this.recs.get(id);
    if (!r || !this.userId || r.finishedAt === undefined) return;
    await updateEpisodeDownload(this.userId, id, (d) => {
      delete d.finishedAt;
    });
    await this.refresh(id);
  }

  /** Remove finished downloads per the device setting. Only OPFS files and records; never server data. */
  async sweepFinished(): Promise<string[]> {
    const ids = finishedToRemove(this.list(), this._removeFinished, this.deps.now());
    for (const id of ids) await this.remove(id);
    return ids;
  }

  async updateSnapshot(ep: EpisodeDetail, showTitle: string, coverHash: string | null) {
    if (!this.userId) return;
    await updateEpisodeDownload(this.userId, ep.id, (d) => {
      d.snapshot = { episode: ep, showTitle, coverHash };
      d.refreshedAt = this.deps.now();
      delete d.gone;
    });
    await this.refresh(ep.id);
  }

  // ---- the pump ---------------------------------------------------------------------------------

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0 && this.userId) {
        const id = this.queue.shift() as string;
        const rec = this.recs.get(id);
        if (!rec || rec.status === "complete" || rec.status === "paused") continue;
        await this.run(id);
      }
    } finally {
      this.running = false;
    }
  }

  private fail(id: string, message: string, extra: Partial<EpisodeDownloadRecord> = {}) {
    const userId = this.userId;
    if (!userId) return Promise.resolve();
    return updateEpisodeDownload(userId, id, (d) => {
      d.status = "error";
      d.error = message;
      Object.assign(d, extra);
    }).then(() => this.refresh(id));
  }

  private async run(id: string): Promise<void> {
    const userId = this.userId as string;
    let rec = this.recs.get(id) as EpisodeDownloadRecord;
    const ac = new AbortController();
    this.aborts.set(id, ac);
    try {
      // 1. video without keep_video: ask the server for the audio first
      let audio = false;
      if (rec.snapshot.episode.mediaKind === "video" && rec.audioOnly) {
        audio = true;
        const ok = await this.prepare(id, ac.signal);
        if (!ok) return;
      }
      // 2. gate
      const gate = networkGate(this._wifiOnly, this.deps.connection());
      if (gate !== "ok") {
        await updateEpisodeDownload(userId, id, (d) => {
          d.status = "queued";
          d.note = gate === "savedata" ? "Data saver is on" : "Waiting for Wi-Fi";
        });
        await this.refresh(id);
        return;
      }
      // 3. Background Fetch where supported, else the foreground downloader
      const bg = await this.deps.bgApi();
      if (bg) {
        const regId = bgIdEpisode(userId, id);
        try {
          await bg.fetch(
            regId,
            [
              new Request(
                new URL(
                  episodeFetchPath(id, { bg: true, audio }),
                  globalThis.location?.href ?? "http://localhost/",
                ).href,
                { method: "GET", credentials: "same-origin" },
              ),
            ],
            { title: rec.snapshot.episode.title, downloadTotal: rec.file.size },
          );
          await updateEpisodeDownload(userId, id, (d) => {
            d.status = "downloading";
            d.via = "bgfetch";
            d.bgId = regId;
            delete d.error;
            delete d.note;
          });
          await this.refresh(id);
          return;
        } catch {
          // the browser refused: fall through to the foreground path
        }
      }
      await updateEpisodeDownload(userId, id, (d) => {
        d.status = "downloading";
        d.via = "foreground" as DownloadVia;
        delete d.error;
        delete d.note;
      });
      rec = (await this.refresh(id)) as EpisodeDownloadRecord;
      await this.foreground(rec, audio, ac.signal);
    } catch (err) {
      if (err instanceof DownloadError && err.kind === "aborted") return;
      await this.fail(id, err instanceof Error ? err.message : "Download failed, tap to retry");
    } finally {
      this.aborts.delete(id);
    }
  }

  /** Extraction flow for a video episode: POST, then poll every 2 s for up to 10 minutes. */
  private async prepare(id: string, signal: AbortSignal): Promise<boolean> {
    const userId = this.userId as string;
    await updateEpisodeDownload(userId, id, (d) => {
      d.status = "preparing";
      delete d.error;
    });
    await this.refresh(id);
    let state: EpisodeAudioState;
    try {
      state = await this.deps.prepareAudio(id);
    } catch (err) {
      await this.fail(id, isUnsupportedAudio(err) ? AUDIO_UNSUPPORTED : PREPARE_FAILED, {
        note: isUnsupportedAudio(err) ? "unsupported_audio_codec" : undefined,
      });
      return false;
    }
    const started = this.deps.now();
    while (state.state !== "ready") {
      if (signal.aborted) return false;
      if (this.deps.now() - started > PREPARE_MAX_MS) {
        await this.fail(id, PREPARE_FAILED);
        return false;
      }
      await this.deps.sleep(PREPARE_POLL_MS, signal).catch(() => undefined);
      if (signal.aborted) return false;
      try {
        state = await this.deps.audioState(id);
      } catch (err) {
        await this.fail(id, isUnsupportedAudio(err) ? AUDIO_UNSUPPORTED : PREPARE_FAILED, {
          note: isUnsupportedAudio(err) ? "unsupported_audio_codec" : undefined,
        });
        return false;
      }
      if (state.state === "none") {
        await this.fail(id, PREPARE_FAILED);
        return false;
      }
    }
    if (state.size) {
      await updateEpisodeDownload(userId, id, (d) => {
        d.file.size = state.size as number;
        d.bytesTotal = state.size as number;
      });
      await this.refresh(id);
    }
    return true;
  }

  private async foreground(
    rec: EpisodeDownloadRecord,
    audio: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const userId = rec.userId;
    const id = rec.episodeId;
    let release: (() => void) | null = null;
    try {
      release = (await this.deps.wakeLock?.acquire().catch(() => null)) ?? null;
      let lastEmit = 0;
      const total = await this.downloadOne(
        id,
        rec.file,
        episodeFetchPath(id, { audio }),
        signal,
        (done) => {
          this.live.set(id, done);
          const t = this.deps.now();
          if (t - lastEmit >= 250) {
            lastEmit = t;
            this.emit();
          }
        },
        async (size, etag) => {
          await updateEpisodeDownload(userId, id, (d) => {
            if (size && !d.file.size) {
              d.file.size = size;
              d.bytesTotal = size;
            }
            if (etag) d.file.etag = etag;
          });
        },
      );
      const done = (await updateEpisodeDownload(userId, id, (d) => {
        d.status = "complete";
        d.file.done = true;
        d.file.size = total;
        d.file.bytesDone = total;
        d.bytesTotal = total;
        delete d.error;
        delete d.note;
        delete d.bgId;
      })) as EpisodeDownloadRecord;
      this.live.delete(id);
      await this.refresh(id);
      try {
        await this.deps.prefetchCovers(done);
      } catch {
        // covers are optional
      }
    } finally {
      release?.();
    }
  }

  /** Resumable single-file download. Unlike the book downloader the size may be unknown up front. */
  private async downloadOne(
    id: string,
    file: EpisodeDownloadRecord["file"],
    path: string,
    signal: AbortSignal,
    onBytes: (n: number) => void,
    onMeta: (size: number | undefined, etag: string | undefined) => Promise<void>,
  ): Promise<number> {
    let tries = 0;
    let etag = file.etag;
    let size = file.size;
    for (;;) {
      if (signal.aborted) throw new DownloadError("aborted", "Paused");
      const onDisk = await this.deps.partSize(id);
      const plan: ReturnType<typeof planResume> =
        size > 0
          ? planResume(onDisk, size, etag)
          : onDisk > 0
            ? {
                action: "resume",
                start: onDisk,
                headers: { Range: `bytes=${onDisk}-`, ...(etag ? { "If-Range": etag } : {}) },
              }
            : { action: "fresh", headers: {} };
      if (plan.action === "complete") {
        await this.deps.finalize(id);
        return size;
      }
      try {
        const res = await this.deps.fetch(path, {
          method: "GET",
          headers: plan.headers,
          credentials: "same-origin",
          signal,
        });
        if (res.status === 401) throw new DownloadError("auth", "Sign in again to continue");
        if (res.status === 403)
          throw new DownloadError("forbidden", "Downloads aren't allowed here");
        if (res.status === 404)
          throw new DownloadError("gone", "This episode is no longer on the server");
        if (res.status === 409)
          throw new DownloadError("server", "Audio isn't ready yet, try again");
        if (res.status === 416) {
          await this.deps.removePart(id);
          throw new DownloadError("network", "restart");
        }
        if (res.status === 429 || res.status >= 500)
          throw new DownloadError("network", "Server busy");
        if (!res.ok || !res.body)
          throw new DownloadError("server", "Download failed, tap to retry");
        const newEtag = res.headers.get("ETag") ?? undefined;
        if (newEtag) etag = newEtag;
        let append = false;
        let base = 0;
        if (plan.action === "resume" && res.status === 206) {
          const m = /^bytes (\d+)-\d+\/(\d+|\*)/.exec(res.headers.get("Content-Range") ?? "");
          if (m && Number(m[1]) === plan.start) {
            append = true;
            base = plan.start;
            if (m[2] !== "*") size = Number(m[2]);
          }
        }
        // 200 to a ranged request (upstream without ranges) restarts this file from 0.
        const cl = Number(res.headers.get("Content-Length"));
        const expected =
          !append && res.status === 200 && Number.isFinite(cl) && cl > 0 ? cl : size || undefined;
        if (!append && res.status === 200 && Number.isFinite(cl) && cl > 0) size = cl;
        await onMeta(size || undefined, etag);
        const { writable } = await this.deps.openPart(id, append);
        let written = base;
        try {
          const reader = res.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            await writable.write(value as BufferSource);
            written += value.byteLength;
            onBytes(written);
          }
          await writable.close();
        } catch (err) {
          try {
            await writable.close();
          } catch {
            // keep what was written so the next attempt resumes
          }
          if (isQuotaError(err)) throw new DownloadError("quota", "Not enough space");
          if (err instanceof DOMException && err.name === "AbortError") throw err;
          // A body that ends in an error, with or without Content-Length, is never "complete".
          throw new DownloadError("network", "Connection lost");
        }
        const want = expected ?? 0;
        if (want > 0 && written < want) throw new DownloadError("network", "Connection lost");
        if (want > 0 && written !== want) {
          await this.deps.removePart(id);
          throw new DownloadError("mismatch", "Download failed, tap to retry");
        }
        await this.deps.finalize(id);
        return written;
      } catch (err) {
        if (err instanceof DownloadError) {
          if (err.kind !== "network") throw err;
        } else if (isQuotaError(err)) {
          throw new DownloadError("quota", "Not enough space");
        } else if (err instanceof DOMException && err.name === "AbortError") {
          throw new DownloadError("aborted", "Paused");
        }
        tries++;
        if (tries >= MAX_TRIES) throw new DownloadError("network", "Download failed, tap to retry");
        await this.deps.sleep(backoffMs(tries), signal);
      }
    }
  }
}
