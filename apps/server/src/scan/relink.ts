/**
 * Re-link renamed or moved books (`PHASE2-SPEC.md` 2a.4 step 6a). Pure: takes plain data and
 * decides which new book groups are the old (lost) items under new paths.
 */

export interface SigFile {
  size: number;
  /** Normalised ETag; null when the listing had none. Such a file can never match. */
  etag: string | null;
}

/** Sorted `size|etag` lines; null when any file has no etag (cannot be verified). */
export function signature(files: SigFile[]): string | null {
  if (files.length === 0) return null;
  const lines: string[] = [];
  for (const f of files) {
    if (!f.etag) return null;
    lines.push(`${f.size}|${f.etag}`);
  }
  return lines.sort().join("\n");
}

export interface LostFile extends SigFile {
  /** Epoch ms the file went missing, or null if it only vanished from this listing. */
  missingSince: number | null;
}

export interface LostItem {
  itemId: string;
  files: LostFile[];
}

export interface NewGroup {
  sourceKey: string;
  files: SigFile[];
}

export interface RelinkPlan {
  /** New group `sourceKey` -> existing item id. */
  relinks: { sourceKey: string; itemId: string }[];
  ambiguous: { sourceKey: string; lostItems: number; newBooks: number }[];
}

/**
 * `lost` must only hold items every file of which is absent from the current listing. Files
 * already missing longer than `graceMs` make the item ineligible (it is about to be purged).
 */
export function planRelinks(opts: {
  groups: NewGroup[];
  lost: LostItem[];
  now: number;
  graceMs: number;
}): RelinkPlan {
  const lostBySig = new Map<string, string[]>();
  for (const item of opts.lost) {
    if (
      item.files.some((f) => f.missingSince !== null && opts.now - f.missingSince >= opts.graceMs)
    )
      continue;
    const sig = signature(item.files);
    if (!sig) continue;
    const list = lostBySig.get(sig);
    if (list) list.push(item.itemId);
    else lostBySig.set(sig, [item.itemId]);
  }

  const groupsBySig = new Map<string, string[]>();
  const groupSig = new Map<string, string>();
  for (const g of opts.groups) {
    const sig = signature(g.files);
    if (!sig || !lostBySig.has(sig)) continue;
    groupSig.set(g.sourceKey, sig);
    const list = groupsBySig.get(sig);
    if (list) list.push(g.sourceKey);
    else groupsBySig.set(sig, [g.sourceKey]);
  }

  const plan: RelinkPlan = { relinks: [], ambiguous: [] };
  for (const [sourceKey, sig] of groupSig) {
    const items = lostBySig.get(sig) ?? [];
    const groups = groupsBySig.get(sig) ?? [];
    if (items.length === 1 && groups.length === 1) {
      plan.relinks.push({ sourceKey, itemId: items[0] as string });
    } else {
      plan.ambiguous.push({ sourceKey, lostItems: items.length, newBooks: groups.length });
    }
  }
  return plan;
}
