import type { ItemSummary } from "@soundbucket/api";

export const UNKNOWN_PREACHER = "Unknown preacher";

export type PreacherGroup = { name: string; items: ItemSummary[] };

/** Newest first: publish year, then the day it was added. Messages with no year come last. */
export function newestFirst(a: ItemSummary, b: ItemSummary): number {
  const ya = a.publishYear ?? Number.NEGATIVE_INFINITY;
  const yb = b.publishYear ?? Number.NEGATIVE_INFINITY;
  if (ya !== yb) return yb > ya ? 1 : -1;
  return b.addedAt - a.addedAt || a.title.localeCompare(b.title);
}

/**
 * Sermons grouped by preacher (the book's first author), preachers sorted by name, messages newest
 * first within each. Books with no author go in a final "Unknown preacher" group.
 */
export function groupByPreacher(items: ItemSummary[]): PreacherGroup[] {
  const map = new Map<string, ItemSummary[]>();
  const none: ItemSummary[] = [];
  for (const it of items) {
    const name = it.authors[0]?.name?.trim();
    if (!name) {
      none.push(it);
      continue;
    }
    const list = map.get(name);
    if (list) list.push(it);
    else map.set(name, [it]);
  }
  const groups: PreacherGroup[] = [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { sensitivity: "base" }))
    .map(([name, list]) => ({ name, items: [...list].sort(newestFirst) }));
  if (none.length > 0) groups.push({ name: UNKNOWN_PREACHER, items: [...none].sort(newestFirst) });
  return groups;
}
