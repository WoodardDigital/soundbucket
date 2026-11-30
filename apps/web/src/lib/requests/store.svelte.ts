/**
 * Album requests state shared by the entry points: whether the feature is on for this person, and
 * the two badge counts (their requests that became ready since they last looked, and, for
 * approvers, how many wait for a decision). Everything here is decoration: a failure leaves the
 * entry points hidden and never throws.
 */
import type { RequestsConfig } from "@soundbucket/api";
import { api } from "../api/client";

const SEEN_KEY = "sb.requests.seen";

function seenKey(userId: string): string {
  return `${SEEN_KEY}.${userId}`;
}

/** When this person last opened My requests (ms), or 0. localStorage may be unavailable. */
export function readSeen(userId: string): number {
  try {
    const n = Number(localStorage.getItem(seenKey(userId)));
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

export function writeSeen(userId: string, at = Date.now()): void {
  try {
    localStorage.setItem(seenKey(userId), String(at));
  } catch {
    // private mode or storage disabled: the badge just stays
  }
}

class RequestsStore {
  config = $state<RequestsConfig | null>(null);
  /** Their requests that became available since they last opened My requests. */
  availableCount = $state(0);
  /** Approvers: requests waiting for approval (capped by the page size). */
  pendingCount = $state(0);
  pendingMore = $state(false);
  private inflight: Promise<void> | null = null;

  /** Phase 7 is on and this person may ask for albums. */
  get canRequest(): boolean {
    return this.config?.enabled === true && this.config.canRequest;
  }
  get enabled(): boolean {
    return this.config?.enabled === true;
  }
  get canApprove(): boolean {
    return this.config?.enabled === true && this.config.canApprove === true;
  }

  /** Read the config once per page load; `force` re-reads it (after a request used up a slot). */
  load(force = false): Promise<void> {
    if (this.config && !force) return Promise.resolve();
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        this.config = await api.requestsConfig();
      } catch {
        // keep what we had: entry points stay as they were
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  /** A request just used one of today's slots. */
  used(): void {
    const c = this.config;
    if (c && c.remainingToday !== null) {
      this.config = { ...c, remainingToday: Math.max(0, c.remainingToday - 1) };
    }
  }

  /** Refresh the badge counts. Cheap: one or two small list calls. */
  async loadBadges(userId: string | null): Promise<void> {
    await this.load();
    if (!this.enabled) return;
    try {
      if (this.canRequest && userId) {
        const seen = readSeen(userId);
        const r = await api.requests({ mine: true, status: "available", limit: 50 });
        this.availableCount = r.requests.filter((x) => (x.availableAt ?? 0) > seen).length;
      }
      if (this.canApprove) {
        const r = await api.requests({ status: "pending_approval", limit: 100 });
        this.pendingCount = r.requests.length;
        this.pendingMore = r.nextCursor !== null;
      }
    } catch {
      // badges are optional
    }
  }

  reset(): void {
    this.config = null;
    this.availableCount = 0;
    this.pendingCount = 0;
    this.pendingMore = false;
  }
}

export const requestsStore = new RequestsStore();

export function badgeText(n: number, more = false): string {
  return more ? `${n}+` : String(n);
}
