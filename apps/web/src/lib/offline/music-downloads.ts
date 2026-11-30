/**
 * Offline downloads of albums and playlists (3b.6). Pure planning helpers plus `MusicDownloadManager`,
 * a plain-TypeScript state machine with injected dependencies (the reactive wrapper is
 * `music-downloads.svelte.ts`). Tracks are stored once under `tracks/<trackId>` and shared by every
 * record that lists them; the OPFS key is the track id because `TrackSummary` carries no file id.
 */
import type { AlbumDetail, PlaylistDetail, TrackSummary } from "@soundbucket/api";
import { batchFiles, nextBatch } from "./bgfetch-sw";
import { musicCoverTargets } from "./covers";
import {
  DownloadError,
  downloadFile,
  type FgDeps,
  type NetworkInfo,
  networkGate,
} from "./foreground";
import {
  type DownloadVia,
  deleteMusicDownload,
  getMeta,
  getMusicDownload,
  listMusicDownloads,
  type MusicDownloadFile,
  type MusicDownloadKind,
  type MusicDownloadRecord,
  putMusicDownload,
  setMeta,
  updateMusicDownload,
} from "./idb";
import type { BgApiLike, BgRegistrationLike, Progress } from "./manager";
import { bgIdMusic, trackDownloadPath } from "./music-bgfetch-sw";

export type MusicDetail = AlbumDetail | PlaylistDetail;

export const musicKey = (kind: MusicDownloadKind, id: string): string => `${kind}:${id}`;
export const recordKey = (r: Pick<MusicDownloadRecord, "kind" | "targetId">): string =>
  musicKey(r.kind, r.targetId);

// ---- pure planning -------------------------------------------------------------------------------

export interface DownloadPlan {
  /** Every track the record lists, in order. Tracks already on disk are marked done. */
  files: MusicDownloadFile[];
  /** Tracks that still have to be fetched. */
  toFetch: TrackSummary[];
  /** Tracks left out because the caller may not download them (`canDownload=false`). */
  skippedNoDownload: number;
  /** Tracks listed that were already on disk from another download. */
  alreadyPresent: number;
  bytesTotal: number;
}

function plan(tracks: TrackSummary[], present: ReadonlySet<string>, filterDownloadable: boolean) {
  const files: MusicDownloadFile[] = [];
  const toFetch: TrackSummary[] = [];
  let skippedNoDownload = 0;
  let alreadyPresent = 0;
  const seen = new Set<string>();
  for (const t of tracks) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    if (filterDownloadable && !t.canDownload && !present.has(t.id)) {
      skippedNoDownload++;
      continue;
    }
    const have = present.has(t.id);
    if (have) alreadyPresent++;
    else toFetch.push(t);
    files.push({ trackId: t.id, size: t.size, bytesDone: have ? t.size : 0, done: have });
  }
  const bytesTotal = files.reduce((s, f) => s + f.size, 0);
  return { files, toFetch, skippedNoDownload, alreadyPresent, bytesTotal } as DownloadPlan;
}

/** Album download: every visible track of the album (the album's own `canDownload` gates the button). */
export function planAlbumDownload(
  album: Pick<AlbumDetail, "tracks">,
  present: ReadonlySet<string> = new Set(),
): DownloadPlan {
  return plan(album.tracks, present, false);
}

/** Playlist download: every visible, downloadable track; present files are not fetched again. */
export function planPlaylistDownload(
  playlist: Pick<PlaylistDetail, "tracks">,
  present: ReadonlySet<string> = new Set(),
): DownloadPlan {
  return plan(playlist.tracks, present, true);
}

export function planFor(
  kind: MusicDownloadKind,
  detail: MusicDetail,
  present: ReadonlySet<string> = new Set(),
): DownloadPlan {
  return kind === "album"
    ? planAlbumDownload(detail as AlbumDetail, present)
    : planPlaylistDownload(detail as PlaylistDetail, present);
}

/**
 * Has the server's version moved on from the stored snapshot? A smart playlist (it carries a
 * `contentHash` of its ordered track ids): the hash differs. Any other playlist, Liked Songs
 * included: the server `updatedAt` is newer. An album (no `updatedAt`): the set of track ids differs
 * after a rescan.
 */
export function isStale(
  rec: Pick<MusicDownloadRecord, "kind" | "snapshot">,
  fresh: MusicDetail,
): boolean {
  if (rec.kind === "playlist") {
    const f = fresh as PlaylistDetail;
    const s = rec.snapshot as PlaylistDetail;
    if (f.contentHash !== undefined) return f.contentHash !== s.contentHash;
    return f.updatedAt > s.updatedAt;
  }
  const a = new Set(rec.snapshot.tracks.map((t) => t.id));
  const b = new Set(fresh.tracks.map((t) => t.id));
  if (a.size !== b.size) return true;
  for (const id of b) if (!a.has(id)) return true;
  return false;
}

/** Track ids with a finished file in any of the records. */
export function doneTrackIds(
  records: Iterable<MusicDownloadRecord>,
  except?: MusicDownloadRecord,
): Set<string> {
  const out = new Set<string>();
  for (const r of records) {
    if (except && r.kind === except.kind && r.targetId === except.targetId) continue;
    for (const f of r.files) if (f.done) out.add(f.trackId);
  }
  return out;
}

/**
 * Track files that may be deleted when `removing` goes away: those no OTHER record of the same user
 * lists at all (a record that lists a file but has not fetched it yet still needs it).
 */
export function unsharedTrackIds(
  records: Iterable<MusicDownloadRecord>,
  removing: Pick<MusicDownloadRecord, "userId" | "kind" | "targetId" | "files">,
  trackIds: string[] = removing.files.map((f) => f.trackId),
): string[] {
  const needed = new Set<string>();
  for (const r of records) {
    if (r.userId !== removing.userId) continue;
    if (r.kind === removing.kind && r.targetId === removing.targetId) continue;
    for (const f of r.files) needed.add(f.trackId);
  }
  return trackIds.filter((id) => !needed.has(id));
}

/** The virtual "Downloaded" playlist: de-duplicated tracks present in any complete record. */
export function downloadedTracks(records: Iterable<MusicDownloadRecord>): TrackSummary[] {
  const byId = new Map<string, TrackSummary>();
  for (const r of records) {
    if (r.status !== "complete") continue;
    const done = new Set(r.files.filter((f) => f.done).map((f) => f.trackId));
    for (const t of r.snapshot.tracks) if (done.has(t.id) && !byId.has(t.id)) byId.set(t.id, t);
  }
  return [...byId.values()].sort(
    (a, b) =>
      a.albumTitle.localeCompare(b.albumTitle) ||
      a.albumId.localeCompare(b.albumId) ||
      a.disc - b.disc ||
      (a.number ?? Number.MAX_SAFE_INTEGER) - (b.number ?? Number.MAX_SAFE_INTEGER) ||
      a.title.localeCompare(b.title),
  );
}

/** Bytes on disk across records, counting a shared file once. */
export function combinedBytes(records: Iterable<MusicDownloadRecord>): number {
  const sizes = new Map<string, number>();
  for (const r of records) for (const f of r.files) if (f.done) sizes.set(f.trackId, f.size);
  let n = 0;
  for (const v of sizes.values()) n += v;
  return n;
}

// ---- manager -------------------------------------------------------------------------------------

export interface MusicManagerDeps {
  fg: FgDeps;
  bgApi(): Promise<BgApiLike | null>;
  storageEstimate(): Promise<{ usage?: number; quota?: number }>;
  persist(): Promise<boolean>;
  connection(): NetworkInfo | undefined;
  persisted?(): Promise<boolean>;
  /** Size of a finished track file on disk, or null. */
  trackSize(trackId: string): Promise<number | null>;
  removeTracks(trackIds: string[]): Promise<void>;
  removeAllTracks(): Promise<void>;
  prefetchCovers(rec: MusicDownloadRecord): Promise<void>;
  wakeLock?: { acquire(): Promise<() => void> };
  now(): number;
  origin?: string;
}

export type MusicManagerListener = () => void;

export function pickMusicPath(bgAvailable: boolean): DownloadVia {
  return bgAvailable ? "bgfetch" : "foreground";
}

export class MusicDownloadManager {
  private userId: string | null = null;
  private recs = new Map<string, MusicDownloadRecord>();
  private live = new Map<string, number>();
  private fgAbort = new Map<string, AbortController>();
  private fgRunning: string | null = null;
  private bgStarting = false;
  private listeners = new Set<MusicManagerListener>();
  private _wifiOnly = true;
  private pumping = false;
  private pumpAgain = false;

  constructor(private readonly deps: MusicManagerDeps) {}

  onChange(cb: MusicManagerListener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  private emit(): void {
    for (const l of this.listeners) l();
  }

  get wifiOnly(): boolean {
    return this._wifiOnly;
  }

  list(): MusicDownloadRecord[] {
    return [...this.recs.values()].sort((a, b) => a.addedAt - b.addedAt);
  }
  get(kind: MusicDownloadKind, id: string): MusicDownloadRecord | undefined {
    return this.recs.get(musicKey(kind, id));
  }
  stateOf(
    kind: MusicDownloadKind,
    id: string,
  ): "none" | "queued" | "downloading" | "paused" | "error" | "complete" {
    return this.get(kind, id)?.status ?? "none";
  }
  isDownloaded(kind: MusicDownloadKind, id: string): boolean {
    return this.get(kind, id)?.status === "complete";
  }
  progress(
    kind: MusicDownloadKind,
    id: string,
  ): (Progress & { tracksDone: number; tracksTotal: number }) | null {
    const r = this.get(kind, id);
    if (!r) return null;
    const done = r.files.reduce((s, f) => s + (f.done ? f.size : f.bytesDone), 0);
    return {
      bytesDone: Math.max(done, this.live.get(recordKey(r)) ?? 0),
      bytesTotal: r.bytesTotal,
      tracksDone: r.files.filter((f) => f.done).length,
      tracksTotal: r.files.length,
    };
  }
  /** Track ids with a finished file in any record (offline-playable). */
  trackIndex(): Set<string> {
    return doneTrackIds(this.recs.values());
  }
  totalBytes(): number {
    return combinedBytes(this.recs.values());
  }
  downloadedTracks(): TrackSummary[] {
    return downloadedTracks(this.recs.values());
  }

  async load(userId: string): Promise<void> {
    this.userId = userId;
    this._wifiOnly = (await getMeta<boolean>("wifiOnly")) ?? true;
    this.recs = new Map((await listMusicDownloads(userId)).map((r) => [recordKey(r), r]));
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

  /** Re-read IndexedDB, attach to live registrations, requeue what has no runner. */
  async reconcile(): Promise<void> {
    if (!this.userId) return;
    const userId = this.userId;
    const fresh = await listMusicDownloads(userId);
    const bg = await this.deps.bgApi();
    for (const r of fresh) {
      if (r.status === "downloading" && r.via === "bgfetch") {
        const reg = bg && r.bgId ? await bg.get(r.bgId).catch(() => undefined) : undefined;
        if (reg) this.attachProgress(r, reg);
        else
          await updateMusicDownload(userId, r.kind, r.targetId, (d) => {
            d.status = "queued";
            d.via = "foreground";
            delete d.bgId;
          });
      } else if (
        r.status === "downloading" &&
        r.via === "foreground" &&
        this.fgRunning !== recordKey(r)
      ) {
        await updateMusicDownload(userId, r.kind, r.targetId, (d) => {
          d.status = "queued";
        });
      }
    }
    this.recs = new Map((await listMusicDownloads(userId)).map((r) => [recordKey(r), r]));
    this.emit();
    void this.pump();
  }

  private attachProgress(rec: MusicDownloadRecord, reg: BgRegistrationLike): void {
    const done = rec.files.filter((f) => f.done).reduce((s, f) => s + f.size, 0);
    reg.addEventListener("progress", () => {
      this.live.set(recordKey(rec), done + reg.downloaded);
      this.emit();
    });
  }

  private async refreshRecord(
    kind: MusicDownloadKind,
    id: string,
  ): Promise<MusicDownloadRecord | undefined> {
    if (!this.userId) return undefined;
    const r = await getMusicDownload(this.userId, kind, id);
    if (r) this.recs.set(recordKey(r), r);
    else this.recs.delete(musicKey(kind, id));
    this.emit();
    return r;
  }

  private async checkSpace(bytesNeeded: number): Promise<void> {
    const est = await this.deps.storageEstimate();
    if (est.quota !== undefined && est.usage !== undefined && est.quota - est.usage < bytesNeeded) {
      throw new DownloadError("quota", "Not enough space");
    }
  }

  private async askPersist(): Promise<void> {
    if (await getMeta<boolean>("persistAsked")) return;
    await setMeta("persistAsked", true);
    try {
      await setMeta("persisted", await this.deps.persist());
    } catch {
      // best effort
    }
  }

  /** Start (or restart) an album or playlist download. Throws DownloadError("quota") when it will not fit. */
  async start(kind: MusicDownloadKind, detail: MusicDetail): Promise<void> {
    if (!this.userId) throw new Error("not signed in");
    const existing = this.get(kind, detail.id);
    if (existing && (existing.status === "complete" || existing.status === "downloading")) return;
    const present = doneTrackIds(this.recs.values(), existing);
    const p = planFor(kind, detail, present);
    const have = existing
      ? new Set(existing.files.filter((f) => f.done).map((f) => f.trackId))
      : new Set<string>();
    await this.checkSpace(p.toFetch.filter((t) => !have.has(t.id)).reduce((s, t) => s + t.size, 0));
    await this.askPersist();
    const bg = await this.deps.bgApi();
    const files = p.files.map((f) => {
      const old = existing?.files.find((x) => x.trackId === f.trackId);
      return old?.done ? old : f;
    });
    const allDone = files.every((f) => f.done);
    const rec: MusicDownloadRecord = {
      userId: this.userId,
      kind,
      targetId: detail.id,
      status: allDone ? "complete" : "queued",
      via: pickMusicPath(!!bg),
      files,
      snapshot: detail,
      bytesTotal: p.bytesTotal,
      addedAt: existing?.addedAt ?? this.deps.now(),
      ...(p.skippedNoDownload > 0 ? { skipped: p.skippedNoDownload } : {}),
    };
    await putMusicDownload(rec);
    this.recs.set(recordKey(rec), rec);
    this.emit();
    if (allDone) await this.deps.prefetchCovers(rec).catch(() => undefined);
    await this.pump();
  }

  async pause(kind: MusicDownloadKind, id: string): Promise<void> {
    const rec = this.get(kind, id);
    if (rec?.via !== "foreground") return;
    this.fgAbort.get(recordKey(rec))?.abort();
    if (this.fgRunning !== recordKey(rec)) {
      await updateMusicDownload(rec.userId, kind, id, (d) => {
        d.status = "paused";
        delete d.note;
      });
      await this.refreshRecord(kind, id);
    }
  }

  async resume(kind: MusicDownloadKind, id: string): Promise<void> {
    const rec = this.get(kind, id);
    if (!rec || rec.status === "complete" || rec.status === "downloading") return;
    const bg = rec.via === "bgfetch" ? await this.deps.bgApi() : null;
    await updateMusicDownload(rec.userId, kind, id, (d) => {
      d.status = "queued";
      d.via = bg && rec.error === undefined ? "bgfetch" : "foreground";
      delete d.error;
      delete d.note;
    });
    await this.refreshRecord(kind, id);
    await this.pump();
  }

  /** Cancel an active download; finished files are kept. */
  async cancel(kind: MusicDownloadKind, id: string): Promise<void> {
    const rec = this.get(kind, id);
    if (!rec) return;
    const key = recordKey(rec);
    if (rec.via === "bgfetch" && rec.bgId) {
      const bg = await this.deps.bgApi();
      const reg = bg ? await bg.get(rec.bgId).catch(() => undefined) : undefined;
      await reg?.abort().catch(() => false);
      await updateMusicDownload(rec.userId, kind, id, (d) => {
        if (d.status !== "complete") {
          d.status = "paused";
          d.note = "Cancelled";
          delete d.bgId;
        }
      });
    } else {
      this.fgAbort.get(key)?.abort();
      if (this.fgRunning !== key) {
        await updateMusicDownload(rec.userId, kind, id, (d) => {
          d.status = "paused";
          d.note = "Cancelled";
        });
      }
    }
    this.live.delete(key);
    await this.refreshRecord(kind, id);
  }

  /** Remove a download. Track files other downloads still list stay on disk. */
  async remove(kind: MusicDownloadKind, id: string): Promise<void> {
    const rec = this.get(kind, id);
    if (!rec) return;
    const key = recordKey(rec);
    this.fgAbort.get(key)?.abort();
    if (rec.bgId) {
      const bg = await this.deps.bgApi();
      const reg = await bg?.get(rec.bgId).catch(() => undefined);
      await reg?.abort().catch(() => false);
    }
    await this.deps.removeTracks(unsharedTrackIds(this.recs.values(), rec));
    await deleteMusicDownload(rec.userId, kind, id);
    this.recs.delete(key);
    this.live.delete(key);
    this.emit();
  }

  async removeAll(): Promise<void> {
    for (const r of this.list()) await this.remove(r.kind, r.targetId);
    await this.deps.removeAllTracks();
    this.emit();
  }

  async markGone(kind: MusicDownloadKind, id: string): Promise<void> {
    const rec = this.get(kind, id);
    if (!rec || rec.gone) return;
    await updateMusicDownload(rec.userId, kind, id, (d) => {
      d.gone = true;
    });
    await this.refreshRecord(kind, id);
  }

  /**
   * "Update download": match the stored copy to the server's current version. New tracks are
   * fetched, files of removed tracks no other download lists are deleted, the snapshot is replaced.
   * Never called automatically.
   */
  async update(kind: MusicDownloadKind, fresh: MusicDetail): Promise<void> {
    const rec = this.get(kind, fresh.id);
    if (!rec) return;
    const present = doneTrackIds(this.recs.values(), rec);
    const p = planFor(kind, fresh, present);
    const old = new Map(rec.files.map((f) => [f.trackId, f]));
    const files = p.files.map((f) => {
      const o = old.get(f.trackId);
      return o?.done ? o : f;
    });
    const keep = new Set(files.map((f) => f.trackId));
    const dropped = rec.files.filter((f) => !keep.has(f.trackId)).map((f) => f.trackId);
    const newBytes = files.filter((f) => !f.done).reduce((s, f) => s + f.size, 0);
    if (newBytes > 0) await this.checkSpace(newBytes);
    const allDone = files.every((f) => f.done);
    await updateMusicDownload(rec.userId, kind, fresh.id, (d) => {
      d.files = files;
      d.snapshot = fresh;
      d.bytesTotal = p.bytesTotal;
      delete d.gone;
      delete d.error;
      delete d.note;
      if (p.skippedNoDownload > 0) d.skipped = p.skippedNoDownload;
      else delete d.skipped;
      if (!allDone) {
        d.status = "queued";
        delete d.bgId;
      }
    });
    const updated = await this.refreshRecord(kind, fresh.id);
    if (updated)
      await this.deps.removeTracks(unsharedTrackIds(this.recs.values(), updated, dropped));
    if (allDone && updated) await this.deps.prefetchCovers(updated).catch(() => undefined);
    await this.pump();
  }

  // ---- scheduler ---------------------------------------------------------------------------------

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
          await updateMusicDownload(r.userId, r.kind, r.targetId, (d) => {
            d.note = note;
          });
          await this.refreshRecord(r.kind, r.targetId);
        }
      }
      return;
    }
    for (const r of queued) {
      if (r.note === "Waiting for Wi-Fi" || r.note === "Paused (Data Saver)") {
        await updateMusicDownload(r.userId, r.kind, r.targetId, (d) => {
          delete d.note;
        });
        await this.refreshRecord(r.kind, r.targetId);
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

  private async startBackground(rec: MusicDownloadRecord): Promise<void> {
    this.bgStarting = true;
    try {
      const bg = await this.deps.bgApi();
      if (!bg) return void (await this.toForeground(rec));
      const batch = nextBatch(rec.files);
      if (batch < 0) return;
      const files = batchFiles(rec.files, batch).filter((f) => !f.done);
      const id = bgIdMusic(rec.userId, rec.kind, rec.targetId, batch);
      const origin = this.deps.origin ?? "";
      const requests = files.map(
        (f) =>
          new Request(`${origin}${trackDownloadPath(f.trackId)}?bg=1`, {
            method: "GET",
            credentials: "same-origin",
          }),
      );
      const title = "title" in rec.snapshot ? rec.snapshot.title : rec.snapshot.name;
      await updateMusicDownload(rec.userId, rec.kind, rec.targetId, (d) => {
        d.status = "downloading";
        d.bgId = id;
      });
      try {
        const reg = await bg.fetch(id, requests, {
          title,
          downloadTotal: files.reduce((s, f) => s + f.size, 0),
        });
        const r = await this.refreshRecord(rec.kind, rec.targetId);
        if (r) this.attachProgress(r, reg);
      } catch {
        await this.toForeground(rec);
      }
    } finally {
      this.bgStarting = false;
      await this.refreshRecord(rec.kind, rec.targetId);
    }
  }

  private async toForeground(rec: MusicDownloadRecord): Promise<void> {
    await updateMusicDownload(rec.userId, rec.kind, rec.targetId, (d) => {
      d.via = "foreground";
      d.status = "queued";
      delete d.bgId;
    });
    await this.refreshRecord(rec.kind, rec.targetId);
    this.pumpAgain = true;
  }

  private async runForeground(rec: MusicDownloadRecord): Promise<void> {
    const { userId, kind, targetId } = rec;
    const key = recordKey(rec);
    this.fgRunning = key;
    const ctl = new AbortController();
    this.fgAbort.set(key, ctl);
    let release: (() => void) | null = null;
    try {
      release = (await this.deps.wakeLock?.acquire().catch(() => null)) ?? null;
    } catch {
      release = null;
    }
    await updateMusicDownload(userId, kind, targetId, (d) => {
      d.status = "downloading";
      d.via = "foreground";
      delete d.error;
      delete d.note;
    });
    await this.refreshRecord(kind, targetId);
    let lastEmit = 0;
    try {
      for (const file of rec.files) {
        const cur = this.recs.get(key);
        const f = cur?.files.find((x) => x.trackId === file.trackId);
        if (!cur || !f || f.done) continue;
        // Another download may have fetched this track in the meantime.
        if ((await this.deps.trackSize(f.trackId)) === f.size) {
          await this.markDone(rec, f.trackId);
          continue;
        }
        const base = cur.files.filter((x) => x.done).reduce((s, x) => s + x.size, 0);
        let etag = f.etag;
        await downloadFile(this.deps.fg, {
          itemId: "tracks",
          file: { fileId: f.trackId, size: f.size, bytesDone: f.bytesDone, done: f.done, etag },
          url: `${this.deps.origin ?? ""}${trackDownloadPath(f.trackId)}`,
          signal: ctl.signal,
          onEtag: (e) => {
            etag = e;
          },
          onBytes: (n) => {
            const t = this.deps.now();
            this.live.set(key, base + n);
            if (t - lastEmit >= 250) {
              lastEmit = t;
              this.emit();
            }
          },
        });
        await this.markDone(rec, f.trackId, etag);
      }
      await updateMusicDownload(userId, kind, targetId, (d) => {
        d.status = "complete";
        delete d.error;
        delete d.note;
      });
      this.live.delete(key);
      const done = await this.refreshRecord(kind, targetId);
      if (done) await this.deps.prefetchCovers(done).catch(() => undefined);
    } catch (err) {
      const e =
        err instanceof DownloadError
          ? err
          : new DownloadError("server", "Download failed, tap to retry");
      await this.failForeground(rec, e, ctl.signal.aborted);
    } finally {
      release?.();
      this.fgAbort.delete(key);
      this.fgRunning = null;
      await this.refreshRecord(kind, targetId);
      void this.pump();
    }
  }

  private async markDone(rec: MusicDownloadRecord, trackId: string, etag?: string): Promise<void> {
    await updateMusicDownload(rec.userId, rec.kind, rec.targetId, (d) => {
      const x = d.files.find((y) => y.trackId === trackId);
      if (x) {
        x.done = true;
        x.bytesDone = x.size;
        if (etag) x.etag = etag;
      }
    });
    await this.refreshRecord(rec.kind, rec.targetId);
  }

  private async failForeground(
    rec: MusicDownloadRecord,
    e: DownloadError,
    aborted: boolean,
  ): Promise<void> {
    if (!this.recs.has(recordKey(rec))) return; // removed
    await updateMusicDownload(rec.userId, rec.kind, rec.targetId, (d) => {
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

  /** What prefetchCovers should fetch for a record (exported for the store and tests). */
  static coverTargets(rec: MusicDownloadRecord) {
    return musicCoverTargets(rec.kind, rec.snapshot as never);
  }
}
