/** "Mark as not started" for a book (`DELETE /api/items/:id/progress` on the server). */
import type { ItemSummary } from "@soundbucket/api";
import { syncRuntime } from "$lib/sync-runtime.svelte";

interface Known {
  positionMs: number;
  isFinished: boolean;
}

/** Offered when the book has progress or is finished. */
export function canMarkNotStarted(
  book: Pick<ItemSummary, "progress">,
  local?: Known | undefined,
): boolean {
  const p: Known | null | undefined = local ?? book.progress;
  return !!p && (p.positionMs > 0 || p.isFinished);
}

/**
 * The reset is a progress write (position 0, not finished) through the normal queue, so it works offline
 * and is replayed on reconnect; the server stores it as the same reset row `DELETE /api/items/:id/progress`
 * writes, and it travels to other devices through the progress change feed.
 */
export function markNotStarted(book: Pick<ItemSummary, "id" | "durationMs">): Promise<void> {
  return syncRuntime.recordProgress(book.id, {
    positionMs: 0,
    durationMs: book.durationMs,
    isFinished: false,
  });
}
