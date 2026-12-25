/**
 * Snippet sharing state shared by every entry point: whether the server allows it (and its limits),
 * and the one Share sheet (mounted once in the root layout) that every Share button opens.
 * Everything here is decoration: a failed read leaves the entry points hidden and never throws.
 */
import type { ShareKind, ShareLimits } from "@soundbucket/api";
import { api } from "../api/client";

/** What the Share sheet needs to know about the thing being shared. */
export interface ShareTarget {
  kind: ShareKind;
  /** Track id, episode id or item id (audiobook or sermon). */
  id: string;
  title: string;
  /** Artist, show, author or preacher. */
  subtitle: string | null;
  /** Null when the list row did not carry it; the sheet then asks the stream. */
  durationMs: number | null;
  /** Cover: the id the cover URL is built from (album, show or item) and its hash. */
  coverId: string;
  coverHash: string | null;
  /** Set for a whole-playlist share (`kind: "playlist"`, `id` the playlist id or `liked`). */
  playlist?: {
    trackCount: number;
    /** Longest song in ms, or null when the page has not loaded every song. */
    longestMs: number | null;
    /** The Liked Songs tile instead of a cover. */
    liked: boolean;
  };
}

class SharesStore {
  limits = $state<ShareLimits | null>(null);
  /** The share sheet's subject, or null while it is closed. */
  target = $state<ShareTarget | null>(null);
  private inflight: Promise<void> | null = null;

  /** Sharing is on for this server. False until the server has said so. */
  get enabled(): boolean {
    return this.limits?.enabled === true;
  }

  /** Read the limits once per page load; `force` re-reads them. */
  load(force = false): Promise<void> {
    if (this.limits && !force) return Promise.resolve();
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        this.limits = (await api.shares()).limits;
      } catch {
        // keep what we had: entry points stay as they were
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  open(target: ShareTarget): void {
    this.target = target;
  }

  close(): void {
    this.target = null;
  }

  reset(): void {
    this.limits = null;
    this.target = null;
    this.inflight = null;
  }
}

export const sharesStore = new SharesStore();
