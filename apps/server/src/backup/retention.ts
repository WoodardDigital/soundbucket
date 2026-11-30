export interface RetentionPolicy {
  recent: number;
  weekly: number;
  monthly: number;
}

/** `YYYY-Www` using the UTC ISO-8601 week-numbering year. */
export function isoWeekKey(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7; // Mon=1..Sun=7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum); // Thursday of this week
  const year = d.getUTCFullYear();
  const yearStart = Date.UTC(year, 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

export function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * GFS retention. Returns the set of epoch-ms timestamps to keep: the newest `recent`; the newest
 * in each of the newest `weekly` distinct ISO weeks; the newest in each of the newest `monthly`
 * distinct UTC months. The newest backup is always kept. Duplicate timestamps collapse.
 */
export function selectBackupsToKeep(dates: readonly Date[], policy: RetentionPolicy): Set<number> {
  const times = [...new Set(dates.map((d) => d.getTime()))].sort((a, b) => b - a);
  const keep = new Set<number>();
  const newest = times[0];
  if (newest === undefined) return keep;
  keep.add(newest);
  for (const t of times.slice(0, Math.max(0, policy.recent))) keep.add(t);

  const pick = (keyOf: (d: Date) => string, limit: number) => {
    const seen = new Set<string>();
    for (const t of times) {
      if (seen.size >= limit) break;
      const key = keyOf(new Date(t));
      if (seen.has(key)) continue;
      seen.add(key);
      keep.add(t); // first seen in newest-first order = newest of that bucket
    }
  };
  pick(isoWeekKey, Math.max(0, policy.weekly));
  pick(monthKey, Math.max(0, policy.monthly));
  return keep;
}
