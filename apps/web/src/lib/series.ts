import type { ItemSummary } from "@soundbucket/api";

export const NO_SERIES = "No series";

export type SeriesGroup = { name: string; items: ItemSummary[] };

function seqOf(item: ItemSummary, seriesName: string): number {
  const raw = item.series.find((s) => s.name === seriesName)?.sequence;
  const n = raw == null ? Number.NaN : Number.parseFloat(raw);
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

/**
 * Groups books by their first series (the scanner's `series` metadata). Series are ordered by name,
 * books within a series by sequence number (books without one last, in the incoming order), and
 * books with no series go in a final "No series" group.
 */
export function groupBySeries(items: ItemSummary[]): SeriesGroup[] {
  const map = new Map<string, ItemSummary[]>();
  const none: ItemSummary[] = [];
  for (const it of items) {
    const name = it.series[0]?.name;
    if (!name) {
      none.push(it);
      continue;
    }
    const list = map.get(name);
    if (list) list.push(it);
    else map.set(name, [it]);
  }
  const groups: SeriesGroup[] = [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, list]) => ({
      name,
      items: list
        .map((item, i) => ({ item, i }))
        .sort((a, b) => seqOf(a.item, name) - seqOf(b.item, name) || a.i - b.i)
        .map((x) => x.item),
    }));
  if (none.length > 0) groups.push({ name: NO_SERIES, items: none });
  return groups;
}
