import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileTimestamp, removeQuietly } from "../lib/files.js";
import type { BackupStore } from "./store.js";

/** Lives next to the backups; its name does not parse as a backup, so listing and pruning ignore it. */
export const COUNTS_NAME = "backup-counts.json";

/** Tables whose rows are user data. A sharp drop between two backups means something deleted them. */
export const SHRINK_WATCH_TABLES = [
  "play_history",
  "progress",
  "track_likes",
  "playlist_tracks",
  "items",
  "tracks",
  "users",
] as const;

/** A drop of more than this share, and more than MIN_DROP rows, counts as a shrink. */
export const SHRINK_FRACTION = 0.2;
export const MIN_DROP = 100;
/** After this many consecutive held prunes the new counts become the baseline (about a week). */
export const MAX_HELD_PRUNES = 14;

export interface CountsFile {
  /** Counts of the last backup that did not shrink. Shrinks are measured against this. */
  baseline: Record<string, number>;
  baselineName: string;
  /** Prunes held in a row because of a shrink. */
  held: number;
}

export interface Shrink {
  table: string;
  before: number;
  after: number;
}

export function findShrinks(
  before: Record<string, number>,
  after: Record<string, number>,
): Shrink[] {
  const out: Shrink[] = [];
  for (const table of SHRINK_WATCH_TABLES) {
    const b = before[table];
    const a = after[table];
    if (b === undefined || a === undefined) continue;
    if (b - a > MIN_DROP && b - a > b * SHRINK_FRACTION) out.push({ table, before: b, after: a });
  }
  return out;
}

export async function readCounts(store: BackupStore, tmpDir: string): Promise<CountsFile | null> {
  if (!(await store.head(COUNTS_NAME))) return null;
  const dest = join(tmpDir, `counts-${fileTimestamp()}.json`);
  try {
    await store.download(COUNTS_NAME, dest);
    const parsed = JSON.parse(await readFile(dest, "utf8")) as Partial<CountsFile>;
    if (!parsed.baseline || typeof parsed.baseline !== "object") return null;
    return {
      baseline: parsed.baseline,
      baselineName: String(parsed.baselineName ?? ""),
      held: Number(parsed.held ?? 0) || 0,
    };
  } finally {
    await removeQuietly(dest);
  }
}

export async function writeCounts(
  store: BackupStore,
  tmpDir: string,
  data: CountsFile,
): Promise<void> {
  const src = join(tmpDir, `counts-${fileTimestamp()}.json`);
  try {
    await writeFile(src, JSON.stringify(data));
    await store.put(COUNTS_NAME, src, {});
  } finally {
    await removeQuietly(src);
  }
}
