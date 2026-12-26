import { and, desc, eq, inArray } from "drizzle-orm";
import type { Db, DbOrTx } from "../db/client.js";
import { immediate } from "../db/client.js";
import { appSettings, episodes } from "../db/schema.js";

/**
 * Feeds whose downloads were held because most of their episodes changed at once (see
 * chooseQueued in poller.ts). The held episodes are the ones the refresh first saw at `firstSeenAt`,
 * so a hold is just `{ podcastItemId, firstSeenAt, count }` in `app_settings`; no schema change.
 * An admin releases it to queue them for preserve.
 */
export const CHURN_HOLDS_KEY = "podcast.churn_holds";

export interface ChurnHold {
  podcastItemId: string;
  firstSeenAt: number;
  count: number;
}

function read(db: DbOrTx): ChurnHold[] {
  const row = db.select().from(appSettings).where(eq(appSettings.key, CHURN_HOLDS_KEY)).get();
  if (!row) return [];
  try {
    const v = JSON.parse(row.value) as unknown;
    return Array.isArray(v) ? (v as ChurnHold[]) : [];
  } catch {
    return [];
  }
}

function write(db: DbOrTx, holds: ChurnHold[]): void {
  if (holds.length === 0) {
    db.delete(appSettings).where(eq(appSettings.key, CHURN_HOLDS_KEY)).run();
    return;
  }
  const value = JSON.stringify(holds);
  db.insert(appSettings)
    .values({ key: CHURN_HOLDS_KEY, value })
    .onConflictDoUpdate({ target: appSettings.key, set: { value } })
    .run();
}

/** Remember a hold (inside the refresh transaction). */
export function recordChurnHold(tx: DbOrTx, hold: ChurnHold): void {
  write(tx, [
    ...read(tx).filter(
      (h) => !(h.podcastItemId === hold.podcastItemId && h.firstSeenAt === hold.firstSeenAt),
    ),
    hold,
  ]);
}

/** Held feeds (one feed when `podcastItemId` is given), counting what is still held. */
export function listChurnHolds(db: DbOrTx, podcastItemId?: string): ChurnHold[] {
  const all = read(db);
  const live: ChurnHold[] = [];
  for (const h of all) {
    const held = db
      .select({ id: episodes.id })
      .from(episodes)
      .where(
        and(
          eq(episodes.podcastItemId, h.podcastItemId),
          eq(episodes.firstSeenAt, h.firstSeenAt),
          eq(episodes.preserveState, "none"),
        ),
      )
      .all().length;
    if (held > 0) live.push({ ...h, count: held });
  }
  if (live.length !== all.length) write(db, live);
  return podcastItemId ? live.filter((h) => h.podcastItemId === podcastItemId) : live;
}

/**
 * Queue a feed's held episodes for preserve (newest first, at most `limit`). The hold is cleared
 * when everything was queued; with a limit the rest stays held. Returns how many were queued.
 */
export function releaseChurnHold(
  db: Db,
  podcastItemId: string,
  now: number,
  limit?: number,
): number {
  return immediate(db, (tx) => {
    const holds = listChurnHolds(tx, podcastItemId);
    if (holds.length === 0) return 0;
    let queued = 0;
    for (const h of holds) {
      const rows = tx
        .select({ id: episodes.id })
        .from(episodes)
        .where(
          and(
            eq(episodes.podcastItemId, podcastItemId),
            eq(episodes.firstSeenAt, h.firstSeenAt),
            eq(episodes.preserveState, "none"),
          ),
        )
        .orderBy(desc(episodes.pubDate), desc(episodes.id))
        .limit(limit === undefined ? -1 : Math.max(0, limit - queued))
        .all()
        .map((r) => r.id);
      for (let i = 0; i < rows.length; i += 400) {
        queued += tx
          .update(episodes)
          .set({ preserveState: "queued", preserveNextAt: now, updatedAt: now })
          .where(inArray(episodes.id, rows.slice(i, i + 400)))
          .run().changes;
      }
    }
    listChurnHolds(tx, podcastItemId); // drops holds with nothing left
    return queued;
  });
}
