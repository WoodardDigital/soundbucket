/**
 * The member's liked track ids (Phase 8b.1). One set from `GET /api/likes/ids`, loaded lazily on first
 * use and again after `/api/sync` (see `refresh`). Hearts read `has`; `toggle` is optimistic with a
 * rollback and a toast on failure. Liking needs the server, so offline `canEdit` is false and every
 * write does nothing but show the hint.
 */
import { api } from "../api/client";
import { errorMessage } from "../api/messages";
import { session } from "../auth/session.svelte";
import { toast } from "../ui/toast.svelte";

export const LIKES_OFFLINE_HINT = "Liking songs needs a connection.";
const BULK_MAX = 500;

class LikesStore {
  private ids = $state<ReadonlySet<string>>(new Set());
  /** True once the id set has been read from the server for the current user. */
  loaded = $state(false);
  private loading: Promise<void> | null = null;
  private owner: string | null = null;
  private pending = new Set<string>();

  /** How many tracks are liked (in scope, as far as the last load knows). */
  get count(): number {
    return this.ids.size;
  }
  /** False while offline: hearts are disabled and writes are refused. */
  get canEdit(): boolean {
    return !session.offline;
  }

  /** Is this track liked? The first call starts the lazy load (when online). */
  has(trackId: string): boolean {
    this.touch();
    return this.ids.has(trackId);
  }

  /** Start the one-time load if it has not happened for this user. Safe to call from a render. */
  private touch(): void {
    const uid = session.userId;
    if (this.owner !== null && this.owner !== uid) this.reset();
    if (!this.loaded && !this.loading && uid && !session.offline) void this.ensureLoaded();
  }

  /** Load once per session; resolves when the set is ready (or the load failed). */
  ensureLoaded(): Promise<void> {
    if (this.owner !== null && this.owner !== session.userId) this.reset();
    if (this.loaded) return Promise.resolve();
    this.loading ??= this.fetchIds().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /** Re-read the set from the server (after `/api/sync`, or a bulk change with skipped tracks). */
  async refresh(): Promise<void> {
    if (!this.loaded && !this.loading) return; // nothing was ever shown: the first use loads it
    await this.fetchIds();
  }

  private async fetchIds(): Promise<void> {
    const uid = session.userId;
    try {
      const r = await api.likeIds();
      if (session.userId !== uid) return;
      this.ids = new Set(r.ids);
      this.owner = uid;
      this.loaded = true;
    } catch {
      // keep what we have; the next use or sync tries again
    }
  }

  private reset(): void {
    this.ids = new Set();
    this.loaded = false;
    this.loading = null;
    this.owner = null;
    this.pending.clear();
  }

  private put(trackId: string, liked: boolean): void {
    const next = new Set(this.ids);
    if (liked) next.add(trackId);
    else next.delete(trackId);
    this.ids = next;
  }

  /**
   * Flip one heart at once and tell the server; roll back and toast when that fails. Returns the
   * final liked state (unchanged when offline, busy or failed).
   */
  async toggle(trackId: string): Promise<boolean> {
    if (!this.canEdit) {
      toast.show(LIKES_OFFLINE_HINT);
      return this.ids.has(trackId);
    }
    if (this.pending.has(trackId)) return this.ids.has(trackId);
    if (!this.loaded) await this.ensureLoaded();
    const before = this.ids.has(trackId);
    this.pending.add(trackId);
    this.put(trackId, !before);
    try {
      if (before) await api.unlikeTrack(trackId);
      else await api.likeTrack(trackId);
      return !before;
    } catch (err) {
      this.put(trackId, before);
      toast.show(errorMessage(err));
      return before;
    } finally {
      this.pending.delete(trackId);
    }
  }

  /**
   * Like or unlike many tracks (an album, a selection) through `POST /api/likes`, 500 at a time.
   * Returns the totals, or null when offline or a call failed. The set is re-read afterwards when
   * the server skipped any track or only part of the work was done.
   */
  async setMany(
    trackIds: string[],
    liked: boolean,
  ): Promise<{ changed: number; skipped: number } | null> {
    if (!this.canEdit) {
      toast.show(LIKES_OFFLINE_HINT);
      return null;
    }
    const unique = [...new Set(trackIds)];
    if (unique.length === 0) return { changed: 0, skipped: 0 };
    if (!this.loaded) await this.ensureLoaded();
    let changed = 0;
    let skipped = 0;
    try {
      for (let i = 0; i < unique.length; i += BULK_MAX) {
        const chunk = unique.slice(i, i + BULK_MAX);
        const r = await api.bulkLike(chunk, liked);
        changed += r.changed;
        skipped += r.skipped;
        if (r.skipped === 0) for (const id of chunk) this.put(id, liked);
      }
    } catch (err) {
      toast.show(errorMessage(err));
      await this.refresh();
      return null;
    }
    if (skipped > 0) await this.refresh();
    return { changed, skipped };
  }

  /** Forget everything (sign-out). */
  clear(): void {
    this.reset();
  }
}

export const likes = new LikesStore();
