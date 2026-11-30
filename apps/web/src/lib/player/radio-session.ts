/**
 * Radio state for one listening session (Phase 8b.5). Pure and in memory: no DOM, no element. It
 * remembers every track id played or queued in this radio (`exclude` for the next batch, newest 1000),
 * the opaque `session` token the server returned last, and whether more batches may be asked for.
 * The engine asks `needsMore(remaining)` when a track starts and `nextBatch()` when it does.
 */
import type { RadioRequest, RadioResponse, RadioSeed, TrackSummary } from "@soundbucket/api";

export interface RadioApi {
  radio(body: RadioRequest): Promise<RadioResponse>;
}

/** Fetch the next batch when this many tracks (or fewer) are left in the queue. */
export const RADIO_LOW_WATER = 3;
export const RADIO_BATCH = 25;
/** The server accepts at most this many excluded ids. */
export const RADIO_EXCLUDE_MAX = 1000;

export class RadioSession {
  /** A radio is running and may fetch more. False after `clear()` or an empty batch. */
  active = false;
  /** The last session token the server sent. */
  session: string | null = null;
  seedTitle = "";
  private seed: RadioSeed | null = null;
  private seen: string[] = [];
  private seenSet = new Set<string>();
  private fetching = false;
  /** Bumped by start/clear so a batch that lands after either is dropped. */
  private epoch = 0;

  constructor(private readonly api: RadioApi) {}

  /** Ids to send as `exclude`: everything played or queued, newest 1000. */
  get exclude(): string[] {
    return this.seen.slice(-RADIO_EXCLUDE_MAX);
  }

  private remember(ids: string[]): void {
    for (const id of ids) {
      if (this.seenSet.has(id)) continue;
      this.seenSet.add(id);
      this.seen.push(id);
    }
    // Keep the most recent ids only; older ones fall out of the exclude list.
    if (this.seen.length > RADIO_EXCLUDE_MAX * 2) {
      this.seen = this.seen.slice(-RADIO_EXCLUDE_MAX);
      this.seenSet = new Set(this.seen);
    }
  }

  /**
   * Ask for the first batch. `exclude` seeds the played-or-queued list (autoplay passes the finished
   * context). Rejects when the request fails; the previous radio is then left as it was.
   */
  async start(
    seed: RadioSeed,
    opts: { exclude?: string[]; limit?: number } = {},
  ): Promise<RadioResponse> {
    const exclude = (opts.exclude ?? []).slice(-RADIO_EXCLUDE_MAX);
    const res = await this.api.radio({
      seed,
      limit: opts.limit ?? RADIO_BATCH,
      ...(exclude.length > 0 ? { exclude } : {}),
    });
    this.epoch++;
    this.seed = seed;
    this.seen = [];
    this.seenSet = new Set();
    this.remember(exclude);
    this.remember(res.tracks.map((t) => t.id));
    this.session = res.session;
    this.seedTitle = res.seedTitle;
    this.fetching = false;
    this.active = res.tracks.length > 0;
    return res;
  }

  /** Should the engine fetch another batch now? */
  needsMore(remaining: number): boolean {
    return this.active && !this.fetching && remaining <= RADIO_LOW_WATER;
  }

  /**
   * Fetch the next batch (never two at once). Returns the tracks to `extend` the queue with, or
   * `[]` when a fetch is already running, the radio was cleared meanwhile, the request failed or
   * the batch was empty (which ends the radio: nothing more is asked for).
   */
  async nextBatch(): Promise<TrackSummary[]> {
    if (!this.active || this.fetching || !this.seed) return [];
    const epoch = this.epoch;
    this.fetching = true;
    try {
      const res = await this.api.radio({
        seed: this.seed,
        limit: RADIO_BATCH,
        exclude: this.exclude,
        ...(this.session ? { session: this.session } : {}),
      });
      if (epoch !== this.epoch) return [];
      this.session = res.session;
      const fresh = res.tracks.filter((t) => !this.seenSet.has(t.id));
      if (fresh.length === 0) {
        this.active = false;
        return [];
      }
      this.remember(fresh.map((t) => t.id));
      return fresh;
    } catch {
      return [];
    } finally {
      if (epoch === this.epoch) this.fetching = false;
    }
  }

  /** Forget everything (stop, a different context, sign-out). */
  clear(): void {
    this.epoch++;
    this.active = false;
    this.session = null;
    this.seedTitle = "";
    this.seed = null;
    this.seen = [];
    this.seenSet = new Set();
    this.fetching = false;
  }
}
