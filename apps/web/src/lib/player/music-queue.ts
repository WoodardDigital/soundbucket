/**
 * Music context state machine (3b.4). Pure: no DOM, no element, no network. The player is handed
 * a *context* (an album or a playlist, in list order) and a start index; this module owns `order`
 * (a permutation of list indices), `position` into it, `shuffle` and `repeat`. There is no other
 * way to add, remove or reorder what plays, with one exception: `extend(tracks)` appends to the end
 * (radio and autoplay only). Nothing is ever inserted, removed or reordered by hand.
 */

export type Repeat = "off" | "all" | "one";
export type ContextType = "album" | "playlist" | "liked" | "radio";

export interface QueueTrack {
  id: string;
}

export interface MusicContext<T extends QueueTrack = QueueTrack> {
  type: ContextType;
  id: string;
  name: string;
  tracks: T[];
  /** The "Downloaded" playlist: no server counterpart, history context type is null. */
  virtual?: boolean;
}

export type Random = () => number;

/** In-place Fisher-Yates over a copy. */
export function shuffled<T>(items: T[], random: Random): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j] as T, a[i] as T];
  }
  return a;
}

export const RESTART_AFTER_MS = 3000;

export class MusicQueue<T extends QueueTrack = QueueTrack> {
  tracks: T[] = [];
  /** List indices in play order. */
  order: number[] = [];
  /** Index into `order` of the current track. */
  position = 0;
  shuffle = false;
  repeat: Repeat = "off";
  /** The last track ended with repeat off: the queue sits at the start of the round, stopped. */
  stopped = false;
  /** List indices heard in this round, in the order they were left (used when shuffle turns on). */
  private heard: number[] = [];
  /** Offline skipping: a track that is not available is skipped while this returns false. */
  private available: ((t: T) => boolean) | null = null;

  constructor(private readonly random: Random = Math.random) {}

  /** Start a context at list index `startIndex`, or at a random track when shuffle is on and none is given. */
  load(
    tracks: T[],
    startIndex: number | null,
    opts: { shuffle?: boolean; available?: ((t: T) => boolean) | null } = {},
  ): void {
    this.tracks = tracks;
    this.heard = [];
    this.stopped = false;
    this.available = opts.available ?? null;
    if (opts.shuffle !== undefined) this.shuffle = opts.shuffle;
    const n = tracks.length;
    if (n === 0) {
      this.order = [];
      this.position = 0;
      return;
    }
    const identity = tracks.map((_, i) => i);
    let start = startIndex;
    if (start === null || start < 0 || start >= n) {
      start = this.shuffle ? Math.floor(this.random() * n) : this.firstAvailableIndex(identity);
    }
    if (this.shuffle) {
      const rest = shuffled(
        identity.filter((i) => i !== start),
        this.random,
      );
      this.order = [start, ...rest];
      this.position = 0;
    } else {
      this.order = identity;
      this.position = start;
    }
  }

  private firstAvailableIndex(order: number[]): number {
    for (const i of order) if (this.isAvailable(i)) return i;
    return order[0] ?? 0;
  }

  private isAvailable(listIndex: number): boolean {
    const t = this.tracks[listIndex];
    return !!t && (!this.available || this.available(t));
  }

  /**
   * Append tracks to the end of the context (radio and autoplay). Existing `order` and the current
   * position are untouched. In list order the new tracks follow in the given order; when shuffled they
   * go to the end of `order` in a random order of their own (the part already played or queued does
   * not move). Returns the `order` position of the first appended track, or -1 when nothing was added;
   * a caller whose queue had ended (`stopped`) can `jumpToOrder` there to continue.
   */
  extend(more: T[]): number {
    if (more.length === 0) return -1;
    const firstPos = this.order.length;
    const base = this.tracks.length;
    this.tracks = [...this.tracks, ...more];
    const added = more.map((_, i) => base + i);
    this.order = [...this.order, ...(this.shuffle ? shuffled(added, this.random) : added)];
    return firstPos;
  }

  setAvailable(fn: ((t: T) => boolean) | null): void {
    this.available = fn;
  }

  get size(): number {
    return this.tracks.length;
  }

  get currentIndex(): number {
    return this.order[this.position] ?? -1;
  }

  get current(): T | null {
    return this.tracks[this.currentIndex] ?? null;
  }

  // ---- shuffle / repeat -------------------------------------------------------------------

  /** Turn shuffle on or off. The current track stays current. */
  setShuffle(on: boolean): void {
    if (on === this.shuffle) return;
    this.shuffle = on;
    if (this.order.length === 0) return;
    const cur = this.currentIndex;
    if (on) {
      const played = [...new Set(this.heard)].filter((i) => i !== cur);
      const playedSet = new Set(played);
      const rest = this.order.filter((i) => i !== cur && !playedSet.has(i));
      this.order = [...played, cur, ...shuffled(rest, this.random)];
      this.position = played.length;
    } else {
      // Back to list order, continuing after the current track's list position.
      this.order = this.tracks.map((_, i) => i);
      this.position = cur;
    }
  }

  toggleShuffle(): boolean {
    this.setShuffle(!this.shuffle);
    return this.shuffle;
  }

  cycleRepeat(): Repeat {
    this.repeat = this.repeat === "off" ? "all" : this.repeat === "all" ? "one" : "off";
    return this.repeat;
  }

  // ---- movement ---------------------------------------------------------------------------

  private markLeft(): void {
    const i = this.currentIndex;
    if (i >= 0 && !this.heard.includes(i)) this.heard.push(i);
  }

  /** Next position after `from` that is available, or -1. */
  private nextAvailable(from: number): number {
    for (let p = from + 1; p < this.order.length; p++) {
      if (this.isAvailable(this.order[p] as number)) return p;
    }
    return -1;
  }

  /**
   * Advance. `auto` is true for the element's `ended`: repeat one then replays the same track
   * (returned again); the Next button (`auto` false) still advances. Returns the track to play, or
   * null when the context ended (repeat off): the queue then rests at the start of the round.
   */
  next(auto = false): T | null {
    if (this.order.length === 0) return null;
    if (auto && this.repeat === "one") return this.current;
    this.markLeft();
    const p = this.nextAvailable(this.position);
    if (p >= 0) {
      this.position = p;
      this.stopped = false;
      return this.current;
    }
    if (this.repeat === "all") return this.wrap();
    // End of the context, repeat off: stop at the start of the round, ready for Play.
    this.heard = [];
    this.position = Math.max(this.nextAvailable(-1), 0);
    this.stopped = true;
    return null;
  }

  /** Start a new round (repeat all). A shuffled round is reshuffled and never opens with the track that just ended. */
  private wrap(): T | null {
    const justEnded = this.currentIndex;
    this.heard = [];
    if (this.shuffle) {
      const all = this.tracks.map((_, i) => i);
      const order = shuffled(all, this.random);
      if (order.length > 1 && order[0] === justEnded) {
        const j = 1 + Math.floor(this.random() * (order.length - 1));
        [order[0], order[j]] = [order[j] as number, order[0] as number];
      }
      this.order = order;
    } else {
      this.order = this.tracks.map((_, i) => i);
    }
    const p = this.nextAvailable(-1);
    if (p < 0) return null;
    this.position = p;
    return this.current;
  }

  /**
   * Previous: more than 3 s into the track restarts it, otherwise the previous track in `order`
   * (the first track restarts). Returns `{restart: true}` when the current track should restart.
   */
  previous(elapsedMs: number): { restart: boolean; track: T | null } {
    if (this.order.length === 0) return { restart: false, track: null };
    if (elapsedMs > RESTART_AFTER_MS) return { restart: true, track: this.current };
    for (let p = this.position - 1; p >= 0; p--) {
      if (this.isAvailable(this.order[p] as number)) {
        this.position = p;
        this.stopped = false;
        return { restart: false, track: this.current };
      }
    }
    return { restart: true, track: this.current };
  }

  /** Jump to a position in `order` (a tap in Up next). */
  jumpToOrder(pos: number): T | null {
    if (pos < 0 || pos >= this.order.length) return null;
    if (pos !== this.position) this.markLeft();
    this.position = pos;
    this.stopped = false;
    return this.current;
  }

  /** Play a specific track of the context by id (a tap in a list while it is the context). */
  jumpToTrack(id: string): T | null {
    const idx = this.tracks.findIndex((t) => t.id === id);
    if (idx < 0) return null;
    const pos = this.order.indexOf(idx);
    return pos < 0 ? null : this.jumpToOrder(pos);
  }

  // ---- up next ----------------------------------------------------------------------------

  /** Everything still to come in this round, available tracks only, with their `order` position. */
  remaining(): { track: T; pos: number }[] {
    const out: { track: T; pos: number }[] = [];
    for (let p = this.position + 1; p < this.order.length; p++) {
      const t = this.tracks[this.order[p] as number];
      if (t && this.isAvailable(this.order[p] as number)) out.push({ track: t, pos: p });
    }
    return out;
  }

  /** The next `n` tracks (the Up next card). Stops after `n`: a context can hold 1,000 tracks. */
  upNext(n = 3): { track: T; pos: number }[] {
    const out: { track: T; pos: number }[] = [];
    for (let p = this.position + 1; p < this.order.length && out.length < n; p++) {
      const t = this.tracks[this.order[p] as number];
      if (t && this.isAvailable(this.order[p] as number)) out.push({ track: t, pos: p });
    }
    return out;
  }
}
