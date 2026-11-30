/**
 * Local progress state per book (the caller's own), fed by the server (home/items/sync results) and by
 * the player. Client-side last-write-wins on `clientUpdatedAt`.
 */
import type { EpisodeSummary, ItemSummary, ProgressRow } from "@soundbucket/api";
import { lww } from "./offline/progress-queue";

export interface LocalProgress {
  positionMs: number;
  durationMs: number;
  isFinished: boolean;
  clientUpdatedAt: number;
}

class ProgressStore {
  private map = $state<Record<string, LocalProgress>>({});

  get(itemId: string): LocalProgress | undefined {
    return this.map[itemId];
  }

  /** Apply a candidate; returns true when it replaced the stored value (strictly newer). */
  apply(itemId: string, p: LocalProgress): boolean {
    const cur = this.map[itemId];
    const next = lww(cur, p);
    if (next === cur) return false;
    this.map[itemId] = next;
    return true;
  }

  applyRow(row: ProgressRow): boolean {
    // books and episodes share the store: ids are uuids, so they cannot collide
    if (row.targetType !== "book" && row.targetType !== "episode") return false;
    return this.apply(row.targetId, {
      positionMs: row.positionMs,
      durationMs: row.durationMs,
      isFinished: row.isFinished,
      clientUpdatedAt: row.clientUpdatedAt,
    });
  }

  applySummaries(items: (ItemSummary | EpisodeSummary)[]): void {
    for (const it of items) {
      if (!it.progress) continue;
      this.apply(it.id, {
        positionMs: it.progress.positionMs,
        durationMs: it.progress.durationMs,
        isFinished: it.progress.isFinished,
        clientUpdatedAt: it.progress.updatedAt,
      });
    }
  }

  clear(): void {
    this.map = {};
  }

  /** Percent listened for an item (0..100), from the freshest known progress. */
  percent(itemId: string, fallback?: ItemSummary["progress"] | EpisodeSummary["progress"]): number {
    const p =
      this.map[itemId] ??
      (fallback ? { ...fallback, clientUpdatedAt: fallback.updatedAt } : undefined);
    if (!p || p.durationMs <= 0) return 0;
    return p.isFinished ? 100 : Math.min(100, Math.round((p.positionMs / p.durationMs) * 100));
  }
}

export const progressStore = new ProgressStore();
