/**
 * Flushes the offline queue with POST /api/sync. Injected dependencies keep it testable: the HTTP
 * call, the clock, the online check and timers.
 */
import type { SyncRequest, SyncResponse } from "@soundbucket/api";
import { ApiError } from "../api/client";
import {
  interpretSyncResponse,
  type QueueSnapshot,
  removeSettled,
  type SyncOutcome,
  snapshotEmpty,
  snapshotQueue,
  toSyncRequest,
} from "./progress-queue";

export interface SyncDeps {
  send(body: SyncRequest): Promise<SyncResponse>;
  /** The signed-in account: only its queued entries are sent (null sends nothing). */
  userId(): string | null;
  now(): number;
  online(): boolean;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  onOutcome?(outcome: SyncOutcome): void;
  log?(msg: string): void;
}

export const THROTTLE_MS = 10_000;
export const BACKOFF_MIN_MS = 5_000;
export const BACKOFF_MAX_MS = 5 * 60_000;

export type FlushResult = "empty" | "synced" | "offline" | "paused" | "retry" | "busy";

export class SyncManager {
  private timer: unknown = null;
  private flushing = false;
  private pausedForAuth = false;
  private lastFlushAt = Number.NEGATIVE_INFINITY;
  private failures = 0;
  private nextAllowedAt = 0;

  constructor(private readonly deps: SyncDeps) {}

  get paused(): boolean {
    return this.pausedForAuth;
  }

  /** Call after the user signs in again. */
  resume(): void {
    this.pausedForAuth = false;
    this.failures = 0;
    this.nextAllowedAt = 0;
  }

  /** Throttled trailing-edge flush: at most one call per 10 s. */
  schedule(): void {
    if (this.timer !== null || this.pausedForAuth) return;
    const now = this.deps.now();
    const wait = Math.max(0, this.lastFlushAt + THROTTLE_MS - now, this.nextAllowedAt - now);
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      void this.flush();
    }, wait);
  }

  /** Immediate flush (app start, `online`, visible). Ignores the throttle but not backoff after errors. */
  async flush(): Promise<FlushResult> {
    if (this.pausedForAuth) return "paused";
    if (this.flushing) return "busy";
    if (!this.deps.online()) return "offline";
    this.flushing = true;
    try {
      const snap = await snapshotQueue(this.deps.userId());
      if (snapshotEmpty(snap)) return "empty";
      this.lastFlushAt = this.deps.now();
      let res: SyncResponse;
      try {
        res = await this.deps.send(toSyncRequest(snap));
      } catch (err) {
        return this.handleFailure(err);
      }
      this.failures = 0;
      this.nextAllowedAt = 0;
      const outcome = interpretSyncResponse(snap, res);
      for (const d of outcome.dropped) this.deps.log?.(`sync dropped ${d}`);
      await removeSettled(snap, outcome);
      this.deps.onOutcome?.(outcome);
      // More than one batch queued: keep going.
      if (
        snap.progress.length >= 200 ||
        snap.bookmarks.length >= 200 ||
        (snap.plays?.length ?? 0) >= 200
      ) {
        this.flushing = false;
        return await this.flush();
      }
      return "synced";
    } finally {
      this.flushing = false;
    }
  }

  private handleFailure(err: unknown): FlushResult {
    if (err instanceof ApiError && err.status === 401) {
      this.pausedForAuth = true;
      return "paused";
    }
    // network errors, 5xx, 429 and anything else: keep the queue, back off.
    this.failures++;
    const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** (this.failures - 1));
    const retryAfter = err instanceof ApiError && err.retryAfterSec ? err.retryAfterSec * 1000 : 0;
    this.nextAllowedAt = this.deps.now() + Math.max(backoff, retryAfter);
    return "retry";
  }
}

/**
 * Browsers cap the bodies of all in-flight `keepalive` requests at 64 KiB. Stay a little under it
 * (headers count too) and trim what does not fit: it stays queued and goes out on the next flush.
 */
export const KEEPALIVE_BODY_LIMIT = 60 * 1024;

/** Longest prefixes of progress, then bookmarks, then plays whose JSON body fits in `limit` bytes. */
export function trimToKeepaliveLimit(req: SyncRequest, limit = KEEPALIVE_BODY_LIMIT): SyncRequest {
  const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;
  let used = bytes({ progress: [], bookmarks: [], plays: [] });
  const take = <T>(items: T[]): T[] => {
    const out: T[] = [];
    for (const it of items) {
      const n = bytes(it) + 1; // the separating comma
      if (used + n > limit) break;
      used += n;
      out.push(it);
    }
    return out;
  };
  const progress = take(req.progress);
  const bookmarks = take(req.bookmarks);
  return { progress, bookmarks, plays: take(req.plays) };
}

/**
 * `pagehide`: send the queue with a keepalive `fetch` (best effort; the data also stays queued).
 * Not `sendBeacon`: a beacon cannot carry the `X-SoundBucket-Client` header, so a cookie session
 * would fail the server's CSRF check. Returns false when there was nothing to send.
 */
export function beaconFlush(snap: QueueSnapshot, send: BeaconSend = defaultSend): boolean {
  if (snapshotEmpty(snap)) return false;
  const body = trimToKeepaliveLimit(toSyncRequest(snap));
  if (body.progress.length === 0 && body.bookmarks.length === 0 && body.plays.length === 0)
    return false;
  return send("/api/sync", {
    method: "POST",
    keepalive: true,
    credentials: "same-origin",
    headers: { "content-type": "application/json", "X-SoundBucket-Client": "web" },
    body: JSON.stringify(body),
  });
}

export type BeaconSend = (url: string, init: RequestInit) => boolean;

function defaultSend(url: string, init: RequestInit): boolean {
  try {
    if (typeof fetch !== "function") return false;
    fetch(url, init).catch(() => {});
    return true;
  } catch {
    return false;
  }
}
