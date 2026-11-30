/** In-memory (per session) cache of fetched book details, so Home can show "Chapter N". */
import type { ItemDetail } from "@soundbucket/api";
import { chapterIndexAt } from "./player/position";

const details = new Map<string, ItemDetail>();

export function cacheDetail(d: ItemDetail): void {
  details.set(d.id, d);
}
export function cachedDetail(id: string): ItemDetail | undefined {
  return details.get(id);
}
export function clearBooksCache(): void {
  details.clear();
}

/** 1-based chapter number at a position, or null when chapters are unknown. */
export function chapterNumberAt(detail: ItemDetail | undefined, positionMs: number): number | null {
  if (!detail || detail.chapters.length === 0) return null;
  return chapterIndexAt(detail.chapters, positionMs) + 1;
}
