/**
 * Runtime wiring of the offline queue: queue writes, flush triggers (write, online, visible, start,
 * pagehide) and merging of the server's winning rows into local state.
 */
import type { Bookmark, PlayPut, ProgressRow } from "@soundbucket/api";
import { api } from "./api/client";
import { session } from "./auth/session.svelte";
import { likes } from "./music/likes.svelte";
import { downloads } from "./offline/downloads.svelte";
import { getDeviceId } from "./offline/idb";
import type { SyncOutcome } from "./offline/progress-queue";
import {
  queueBookmark,
  queuePlay,
  queueProgress,
  snapshotQueue,
  unmatchedQueueCount,
} from "./offline/progress-queue";
import { beaconFlush, SyncManager } from "./offline/sync";
import { progressStore } from "./progress.svelte";

export type ProgressInput = {
  positionMs: number;
  durationMs: number;
  isFinished: boolean;
  listenedMs?: number;
  clientUpdatedAt?: number;
  /** False when the audio came from an offline copy. Omitted means streamed. */
  streamed?: boolean;
};

class BookmarkStore {
  private map = $state<Record<string, Bookmark[]>>({});

  for(itemId: string): Bookmark[] {
    return this.map[itemId] ?? [];
  }
  /** Replace from a fetched or cached detail, keeping local edits that are still queued. */
  setAll(itemId: string, list: Bookmark[]): void {
    this.map[itemId] = [...list].sort((a, b) => a.positionMs - b.positionMs);
  }
  upsertLocal(b: Bookmark): void {
    const cur = (this.map[b.itemId] ?? []).filter((x) => x.id !== b.id);
    this.map[b.itemId] = [...cur, b].sort((a, c) => a.positionMs - c.positionMs);
  }
  removeLocal(itemId: string, id: string): void {
    this.map[itemId] = (this.map[itemId] ?? []).filter((x) => x.id !== id);
  }
  clear(): void {
    this.map = {};
  }
}
export const bookmarkStore = new BookmarkStore();

class SyncRuntime {
  readonly manager: SyncManager;
  private started = false;
  private deviceIdPromise: Promise<string> | null = null;
  /** Called with winning rows after a flush, before they are merged. The player uses it. */
  onWinners: ((rows: ProgressRow[]) => void) | null = null;
  /** Called when a flush reports an episode as finished (feeds the "remove finished" clock). */
  onEpisodeFinished: ((episodeId: string) => void) | null = null;
  /** Called when the player writes a finished episode. */
  onLocalEpisodeFinished: ((episodeId: string) => void) | null = null;
  /** Count of queued items, for UI (optional). */
  pending = $state(0);
  /** Offline changes from before an upgrade that no account could be matched to (kept, never sent). */
  unmatched = $state(0);

  constructor() {
    this.manager = new SyncManager({
      send: (body) => api.sync(body),
      userId: () => session.userId,
      now: () => Date.now(),
      online: () => (typeof navigator === "undefined" ? true : navigator.onLine),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      onOutcome: (o) => this.handleOutcome(o),
      log: (m) => console.warn(m),
    });
  }

  deviceId(): Promise<string> {
    this.deviceIdPromise ??= getDeviceId();
    return this.deviceIdPromise;
  }

  private handleOutcome(o: SyncOutcome): void {
    if (o.progressRows.length > 0) {
      this.onWinners?.(o.progressRows);
      for (const r of o.progressRows) progressStore.applyRow(r);
      for (const r of o.progressRows) {
        if (r.targetType === "episode" && r.isFinished) this.onEpisodeFinished?.(r.targetId);
      }
    }
    for (const b of o.bookmarkRows) bookmarkStore.upsertLocal(b);
    // Likes change on other devices too: re-read the id set after every sync (no-op until first used).
    void likes.refresh();
  }

  /** Queue a progress write (IndexedDB first), then try to flush. */
  async recordProgress(
    itemId: string,
    p: ProgressInput,
    targetType: "book" | "episode" = "book",
  ): Promise<void> {
    const clientUpdatedAt = p.clientUpdatedAt ?? Date.now();
    progressStore.apply(itemId, {
      positionMs: p.positionMs,
      durationMs: p.durationMs,
      isFinished: p.isFinished,
      clientUpdatedAt,
    });
    if (targetType === "episode" && p.isFinished) this.onLocalEpisodeFinished?.(itemId);
    const userId = session.userId;
    if (!userId) return; // nobody to send it for (signed out mid-play)
    await queueProgress({
      userId,
      itemId,
      // Books keep the exact entry shape they always had; only episodes carry the field.
      ...(targetType === "episode" ? { targetType } : {}),
      body: {
        positionMs: Math.max(0, Math.round(p.positionMs)),
        durationMs: Math.max(1, Math.round(p.durationMs)),
        isFinished: p.isFinished,
        clientUpdatedAt,
        deviceId: await this.deviceId(),
        ...(p.listenedMs && p.listenedMs > 0 ? { listenedMs: Math.round(p.listenedMs) } : {}),
        ...(p.streamed !== undefined ? { streamed: p.streamed } : {}),
      },
    });
    this.manager.schedule();
  }

  /** Queue one music play (history only; music has no progress), then try to flush. */
  async recordPlay(entry: PlayPut): Promise<void> {
    const userId = session.userId;
    if (!userId) return;
    await queuePlay({ ...entry, userId, deviceId: entry.deviceId || (await this.deviceId()) });
    this.manager.schedule();
  }

  /** Create or edit a bookmark locally and queue the sync. */
  async upsertBookmark(
    itemId: string,
    id: string,
    positionMs: number,
    note: string,
    createdAt?: number,
  ): Promise<Bookmark> {
    const now = Date.now();
    const b: Bookmark = {
      id,
      itemId,
      positionMs: Math.max(0, Math.round(positionMs)),
      note,
      createdAt: createdAt ?? now,
      updatedAt: now,
    };
    bookmarkStore.upsertLocal(b);
    const userId = session.userId;
    if (userId) {
      await queueBookmark({
        userId,
        id,
        op: "upsert",
        clientUpdatedAt: now,
        body: { itemId, positionMs: b.positionMs, note, clientUpdatedAt: now },
      });
    }
    this.manager.schedule();
    this.persistBookmarks(itemId);
    return b;
  }

  async deleteBookmark(itemId: string, id: string): Promise<void> {
    const now = Date.now();
    bookmarkStore.removeLocal(itemId, id);
    const userId = session.userId;
    if (userId) {
      await queueBookmark({
        userId,
        id,
        op: "delete",
        clientUpdatedAt: now,
        body: { clientUpdatedAt: now },
      });
    }
    this.manager.schedule();
    this.persistBookmarks(itemId);
  }

  /** Keep the downloaded copy's detail snapshot (with bookmarks) current for offline use. */
  private persistBookmarks(itemId: string): void {
    const rec = downloads.recordOf(itemId);
    if (rec)
      void downloads.manager.updateDetail({ ...rec.detail, bookmarks: bookmarkStore.for(itemId) });
  }

  async flush(): Promise<void> {
    await this.manager.flush();
    this.pending = (await snapshotQueue(session.userId)).progress.length;
    this.unmatched = await unmatchedQueueCount().catch(() => 0);
  }

  /** Install triggers. Call once after sign-in; harmless to call twice. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.manager.resume();
    window.addEventListener("online", () => void this.flush());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void this.flush();
    });
    window.addEventListener("pagehide", () => {
      // only while signed in: the keepalive request carries the session cookie of this account
      if (session.status !== "signed-in") return;
      void snapshotQueue(session.userId).then((s) => beaconFlush(s));
    });
    void this.flush();
  }

  /** After the user signs in again. */
  resume(): void {
    this.manager.resume();
    void this.flush();
  }
}

export const syncRuntime = new SyncRuntime();
