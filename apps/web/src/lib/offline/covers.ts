import type { ItemDetail } from "@soundbucket/api";
import { coverUrl } from "../api/client";

export const COVER_CACHE = "sb-covers-v1";

/** Prefetch cover thumb and full into the cover cache so a downloaded book looks right offline. */
export async function prefetchCovers(detail: Pick<ItemDetail, "id" | "coverHash">): Promise<void> {
  if (typeof caches === "undefined") return;
  const cache = await caches.open(COVER_CACHE);
  for (const size of ["thumb", "full"] as const) {
    const url = coverUrl(detail.id, detail.coverHash, size);
    if (!url) continue;
    try {
      if (!(await cache.match(url))) await cache.add(url);
    } catch {
      // covers are best effort
    }
  }
}

/** Prefetch the given sizes for several covers (albums of a download). */
export async function prefetchCoverList(
  items: { id: string; coverHash: string | null }[],
  sizes: ("thumb" | "full")[] = ["thumb", "full"],
): Promise<void> {
  if (typeof caches === "undefined") return;
  const cache = await caches.open(COVER_CACHE);
  for (const it of items) {
    for (const size of sizes) {
      const url = coverUrl(it.id, it.coverHash, size);
      if (!url) continue;
      try {
        if (!(await cache.match(url))) await cache.add(url);
      } catch {
        // covers are best effort
      }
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
