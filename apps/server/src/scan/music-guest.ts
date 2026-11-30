/**
 * Guest albums. Some taggers write the ALBUM ARTIST of a track with guest artists as the combined
 * credit ("The Piano Guys, Lexi Walker") and file each such track in its own folder, so one album
 * ("Christmas Together") shows up as several. After a scan, such a "guest album" is folded into its
 * main album: its tracks are shown under the main album (`tracks.album_item_id`), while
 * `tracks.origin_item_id` remembers the folder's own item so the scan's folder/file bookkeeping,
 * rescans and un-merging keep working. The guest item stays as a track-less (so invisible) row.
 *
 * Rule: a non-compilation album whose album-artist value splits into at least two artists and whose
 * FIRST artist is the album artist of another (single-artist, non-compilation, visible) album of the
 * same library with the same normalised title. A combined credit that albums of three or more
 * different titles carry (`Crosby, Stills & Nash`) is a whole name and never split.
 */
import { sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { sortTitle } from "./metadata.js";
import { splitArtists, VARIOUS_ARTISTS } from "./music-merge.js";
import { normName } from "./music-names.js";

/** Guest separators beyond `;`: comma (ASCII and full-width) and feat./ft./featuring. */
const GUEST_SEP = /\s*[,，]\s*|\s+(?:feat\.?|ft\.?|featuring)\s+/i;

/** The artists of an album-artist value; `whole` holds normalised values that are never split. */
export function splitGuestCredit(value: string, whole: ReadonlySet<string> = new Set()): string[] {
  if (whole.has(normName(value))) return [value.trim()];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of splitArtists(value).flatMap((p) => p.split(GUEST_SEP))) {
    const n = part.trim();
    const k = normName(n);
    if (n && !seen.has(k)) {
      seen.add(k);
      out.push(n);
    }
  }
  return out;
}

export interface GuestCandidate {
  itemId: string;
  title: string;
  albumArtist: string;
  compilation: boolean;
  /** Visible tracks of the album's own folder (folded-in tracks count for their origin). */
  ownTracks: number;
}

/** A combined credit carried by albums of at least this many distinct titles is a whole name. */
const WHOLE_MIN_TITLES = 3;

const titleKey = (t: string): string => normName(sortTitle(t));

/** `guest item id -> main item id` for one library. Pure. */
export function planGuestFolds(cands: readonly GuestCandidate[]): Map<string, string> {
  const titlesByArtist = new Map<string, Set<string>>();
  for (const c of cands) {
    const k = normName(c.albumArtist);
    const set = titlesByArtist.get(k);
    if (set) set.add(titleKey(c.title));
    else titlesByArtist.set(k, new Set([titleKey(c.title)]));
  }
  const whole = new Set<string>();
  for (const [k, titles] of titlesByArtist) if (titles.size >= WHOLE_MIN_TITLES) whole.add(k);

  const isVarious = (c: GuestCandidate) =>
    c.compilation || normName(c.albumArtist) === normName(VARIOUS_ARTISTS);

  const mains = new Map<string, GuestCandidate>();
  for (const c of cands) {
    if (c.ownTracks <= 0 || isVarious(c)) continue;
    if (splitGuestCredit(c.albumArtist, whole).length !== 1) continue;
    const key = `${normName(c.albumArtist)}\u0000${titleKey(c.title)}`;
    const cur = mains.get(key);
    if (
      !cur ||
      c.ownTracks > cur.ownTracks ||
      (c.ownTracks === cur.ownTracks && c.itemId < cur.itemId)
    )
      mains.set(key, c);
  }
  const plan = new Map<string, string>();
  for (const c of cands) {
    if (isVarious(c)) continue;
    const parts = splitGuestCredit(c.albumArtist, whole);
    if (parts.length < 2) continue;
    const main = mains.get(`${normName(parts[0] as string)}\u0000${titleKey(c.title)}`);
    if (main && main.itemId !== c.itemId) plan.set(c.itemId, main.itemId);
  }
  return plan;
}

/**
 * Bring the library's folds in line with `planGuestFolds` (same transaction as the scan's
 * cleanup). Writes nothing when the folds are already right.
 */
export function reconcileGuestFolds(tx: Tx, libraryId: string): void {
  const own = new Map(
    tx
      .all<{ owner: string; n: number }>(
        sql`SELECT coalesce(t.origin_item_id, t.album_item_id) AS owner, count(*) AS n
            FROM tracks t JOIN files f ON f.id = t.file_id
            WHERE t.library_id = ${libraryId} AND f.missing_since IS NULL AND f.probe_status = 'ok'
            GROUP BY owner`,
      )
      .map((r) => [r.owner, r.n] as const),
  );
  const cands = tx
    .all<{ id: string; title: string; aa: string; compilation: number }>(
      sql`SELECT i.id, i.title, ar.name AS aa, al.compilation
          FROM items i JOIN albums al ON al.item_id = i.id JOIN artists ar ON ar.id = al.album_artist_id
          WHERE i.library_id = ${libraryId} AND i.kind = 'album'`,
    )
    .map((r) => ({
      itemId: r.id,
      title: r.title,
      albumArtist: r.aa,
      compilation: !!r.compilation,
      ownTracks: own.get(r.id) ?? 0,
    }));
  const plan = planGuestFolds(cands);

  const folded = tx.all<{ o: string; a: string }>(
    sql`SELECT DISTINCT origin_item_id AS o, album_item_id AS a FROM tracks WHERE library_id = ${libraryId} AND origin_item_id IS NOT NULL`,
  );
  const touched = new Set<string>();
  for (const f of folded) {
    if (plan.get(f.o) === f.a) continue;
    tx.run(
      sql`UPDATE tracks SET album_item_id = origin_item_id, origin_item_id = NULL WHERE origin_item_id = ${f.o} AND album_item_id = ${f.a}`,
    );
    touched.add(f.o);
  }
  for (const [guest, main] of plan) {
    const r = tx.run(
      sql`UPDATE tracks SET origin_item_id = ${guest}, album_item_id = ${main} WHERE album_item_id = ${guest} AND origin_item_id IS NULL`,
    );
    if (r.changes > 0) touched.add(guest);
  }

  // Search rows follow: a folded guest has no album row and its tracks carry the main album's
  // title; a guest that is its own album again gets its row (and its title on its tracks) back.
  for (const guest of touched) {
    const main = plan.get(guest);
    tx.run(sql`DELETE FROM music_search WHERE entity_type = 'album' AND entity_id = ${guest}`);
    const title =
      tx.get<{ t: string }>(sql`SELECT title AS t FROM items WHERE id = ${main ?? guest}`)?.t ?? "";
    tx.run(
      sql`UPDATE music_search SET album = ${title} WHERE entity_type = 'track' AND entity_id IN (SELECT id FROM tracks WHERE origin_item_id = ${guest} OR album_item_id = ${guest})`,
    );
    if (!main) {
      tx.run(
        sql`INSERT INTO music_search (entity_type, entity_id, library_id, title, artist, album)
            SELECT 'album', i.id, i.library_id, i.title, ar.name, i.title
            FROM items i JOIN albums al ON al.item_id = i.id JOIN artists ar ON ar.id = al.album_artist_id
            WHERE i.id = ${guest}`,
      );
    }
  }
}
