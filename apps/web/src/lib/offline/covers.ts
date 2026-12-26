import type { ItemDetail } from "@soundbucket/api";
import { coverUrl } from "../api/urls";
import {
  type DownloadRecord,
  type EpisodeDownloadRecord,
  listAllDownloadRecords,
  type MusicDownloadRecord,
} from "./idb";

/**
 * Covers fetched while browsing: first in, first out, at most 600 (the service worker trims it).
 * Cleared on sign-out.
 */
export const COVER_CACHE = "sb-covers-v1";
/**
 * Covers of downloaded items, kept for offline use. Browsing never evicts them and sign-out keeps
 * them (downloads stay on the device); `reconcilePinnedCovers` drops the ones no download uses.
 */
export const PINNED_COVER_CACHE = "sb-covers-pinned-v1";

/** Put one cover in the pinned cache: copied from the browse cache when it is there, else fetched. */
async function pin(pinned: Cache, url: string): Promise<void> {
  try {
    if (await pinned.match(url)) return;
    const browsed = await (await caches.open(COVER_CACHE)).match(url);
    if (browsed) await pinned.put(url, browsed);
    else await pinned.add(url);
  } catch {
    // covers are best effort
  }
}

/** Prefetch cover thumb and full into the pinned cache so a downloaded book looks right offline. */
export async function prefetchCovers(detail: Pick<ItemDetail, "id" | "coverHash">): Promise<void> {
  await prefetchCoverList([detail], ["thumb", "full"]);
}

/** Prefetch the given sizes for several covers (albums of a download) into the pinned cache. */
export async function prefetchCoverList(
  items: { id: string; coverHash: string | null }[],
  sizes: ("thumb" | "full")[] = ["thumb", "full"],
): Promise<void> {
  if (typeof caches === "undefined") return;
  const pinned = await caches.open(PINNED_COVER_CACHE);
  for (const it of items) {
    for (const size of sizes) {
      const url = coverUrl(it.id, it.coverHash, size);
      if (url) await pin(pinned, url);
    }
  }
}

/** What a music download prefetches: an album its own cover (full and thumb), a playlist the thumbs of its albums. */
export function musicCoverTargets(
  kind: "album" | "playlist",
  snapshot: {
    id: string;
    coverHash?: string | null;
    /** A playlist's chosen cover album (its art is `coverHash`). */
    coverAlbumId?: string | null;
    tracks: { albumId: string; coverHash: string | null }[];
  },
): { items: { id: string; coverHash: string | null }[]; sizes: ("thumb" | "full")[] } {
  if (kind === "album") {
    return {
      items: [{ id: snapshot.id, coverHash: snapshot.coverHash ?? null }],
      sizes: ["thumb", "full"],
    };
  }
  const seen = new Map<string, string | null>();
  if (snapshot.coverAlbumId && snapshot.coverHash)
    seen.set(snapshot.coverAlbumId, snapshot.coverHash);
  for (const t of snapshot.tracks) if (!seen.has(t.albumId)) seen.set(t.albumId, t.coverHash);
  return { items: [...seen].map(([id, coverHash]) => ({ id, coverHash })), sizes: ["thumb"] };
}

/** Every cover URL the given downloads (any user, any kind) keep pinned. */
export function pinnedCoverUrls(recs: {
  books: Pick<DownloadRecord, "detail">[];
  music: Pick<MusicDownloadRecord, "kind" | "snapshot">[];
  episodes: Pick<EpisodeDownloadRecord, "snapshot">[];
}): Set<string> {
  const out = new Set<string>();
  const add = (id: string, hash: string | null, sizes: ("thumb" | "full")[]) => {
    for (const size of sizes) {
      const url = coverUrl(id, hash, size);
      if (url) out.add(url);
    }
  };
  for (const b of recs.books) add(b.detail.id, b.detail.coverHash, ["thumb", "full"]);
  for (const m of recs.music) {
    const t = musicCoverTargets(m.kind, m.snapshot as never);
    for (const it of t.items) add(it.id, it.coverHash, t.sizes);
  }
  for (const e of recs.episodes)
    add(e.snapshot.episode.podcastId, e.snapshot.coverHash, ["thumb", "full"]);
  return out;
}

/** The path and query of a cache key, which is what `coverUrl` builds. */
const keyPath = (req: Request): string => {
  const u = new URL(req.url);
  return u.pathname + u.search;
};

/**
 * Make the pinned cache match the downloads on this device: drop covers no download uses any more,
 * and pin covers of downloads made before the pinned cache existed (copied from the browse cache
 * when they are still there; never fetched here).
 */
export async function reconcilePinnedCovers(): Promise<void> {
  if (typeof caches === "undefined") return;
  const needed = pinnedCoverUrls(await listAllDownloadRecords());
  const pinned = await caches.open(PINNED_COVER_CACHE);
  const have = new Set<string>();
  for (const req of await pinned.keys()) {
    const path = keyPath(req);
    if (needed.has(path)) have.add(path);
    else await pinned.delete(req);
  }
  const browse = await caches.open(COVER_CACHE);
  for (const url of needed) {
    if (have.has(url)) continue;
    const hit = await browse.match(url);
    if (hit) await pinned.put(url, hit);
  }
}

let reconcileTimer: ReturnType<typeof setTimeout> | null = null;

/** Reconcile a moment after downloads were removed (several removals share one pass). */
export function schedulePinnedCoverReconcile(ms = 2000): void {
  if (reconcileTimer !== null) clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(() => {
    reconcileTimer = null;
    void reconcilePinnedCovers().catch(() => undefined);
  }, ms);
}

/** Sign-out: forget what this account browsed. Covers of downloads stay (pinned cache). */
export async function clearBrowseCovers(): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    await caches.delete(COVER_CACHE);
  } catch {
    // best effort
  }
}
