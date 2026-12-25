/**
 * What a share points at: the lookups behind "can this be shared" and "what is it called". Each takes
 * the library ids the caller may reach (the member's accessible libraries when creating, only the
 * share's own library when a public link is opened), so hidden and foreign targets are simply absent.
 */
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import type { ShareTargetType } from "../db/schema.js";
import { VISIBLE } from "../items/visibility.js";
import { TRACK_VISIBLE } from "../music/visibility.js";
import { EPISODE_VISIBLE } from "../podcasts/visibility.js";

export type ShareKindName = "track" | "episode" | "book" | "sermon";

export interface ShareTarget {
  type: ShareTargetType;
  id: string;
  kind: ShareKindName;
  libraryId: string;
  /** Null for an episode whose feed gave no duration. */
  durationMs: number | null;
  title: string;
  subtitle: string | null;
  /** Art hash for the cover route, if any. */
  coverHash: string | null;
}

/** Share kind to the table it points into. */
export const targetTypeOf = (kind: ShareKindName): ShareTargetType =>
  kind === "track" ? "track" : kind === "episode" ? "episode" : "book";

const list = (ids: string[]) =>
  sql.join(
    ids.map((i) => sql`${i}`),
    sql`, `,
  );

const clip = (s: string | null, n: number): string | null => (s === null ? null : s.slice(0, n));

/** What a playlist link needs to know about one of its songs right now. */
export interface LiveTrack {
  libraryId: string;
  coverHash: string | null;
}

export function createTargets(db: Db) {
  return {
    /**
     * The snapshot's songs that still exist and are visible, by track id, with their current library
     * and album art. A song missing from the map has gone away. No access check: the caller does it.
     */
    liveTracks(ids: string[]): Map<string, LiveTrack> {
      const out = new Map<string, LiveTrack>();
      for (let i = 0; i < ids.length; i += 400) {
        const part = ids.slice(i, i + 400);
        const rows = db.all<{ id: string; library_id: string; hash: string | null }>(
          sql`SELECT t.id, t.library_id, ar.hash AS hash
            FROM tracks t JOIN files tf ON tf.id = t.file_id JOIN items i ON i.id = t.album_item_id LEFT JOIN art ar ON ar.id = i.cover_art_id
            WHERE t.id IN (${list(part)}) AND ${TRACK_VISIBLE}`,
        );
        for (const r of rows) out.set(r.id, { libraryId: r.library_id, coverHash: r.hash });
      }
      return out;
    },

    /** A visible target of this kind inside `libraryIds`, or null. */
    resolve(kind: ShareKindName, id: string, libraryIds: string[]): ShareTarget | null {
      if (libraryIds.length === 0) return null;
      if (kind === "track") {
        const r = db.get<{
          library_id: string;
          title: string;
          duration_ms: number;
          artists: string | null;
          hash: string | null;
        }>(
          sql`SELECT t.library_id, t.title, t.duration_ms,
            (SELECT group_concat(name, ', ') FROM (SELECT a.name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id = t.id ORDER BY ta.idx)) AS artists,
            ar.hash AS hash
            FROM tracks t JOIN files tf ON tf.id = t.file_id JOIN items i ON i.id = t.album_item_id LEFT JOIN art ar ON ar.id = i.cover_art_id
            WHERE t.id = ${id} AND t.library_id IN (${list(libraryIds)}) AND ${TRACK_VISIBLE}`,
        );
        if (!r) return null;
        return {
          type: "track",
          id,
          kind: "track",
          libraryId: r.library_id,
          durationMs: r.duration_ms,
          title: r.title.slice(0, 300),
          subtitle: clip(r.artists, 300),
          coverHash: r.hash,
        };
      }
      if (kind === "episode") {
        const r = db.get<{
          library_id: string;
          title: string;
          duration_ms: number | null;
          podcast: string;
          hash: string | null;
        }>(
          sql`SELECT p.library_id, e.title, e.duration_ms, p.title AS podcast, a.hash AS hash
            FROM episodes e JOIN items p ON p.id = e.podcast_item_id LEFT JOIN art a ON a.id = p.cover_art_id
            WHERE e.id = ${id} AND p.library_id IN (${list(libraryIds)}) AND ${EPISODE_VISIBLE}`,
        );
        if (!r) return null;
        return {
          type: "episode",
          id,
          kind: "episode",
          libraryId: r.library_id,
          durationMs: r.duration_ms && r.duration_ms > 0 ? r.duration_ms : null,
          title: r.title.slice(0, 300),
          subtitle: clip(r.podcast, 300),
          coverHash: r.hash,
        };
      }
      // Audiobooks and sermons are both items; `kind` must match `items.kind`.
      const r = db.get<{
        library_id: string;
        title: string;
        duration_ms: number;
        author: string | null;
        hash: string | null;
      }>(
        sql`SELECT items.library_id, items.title, items.duration_ms, a.hash AS hash,
          (SELECT pe.name FROM item_people ip JOIN people pe ON pe.id = ip.person_id WHERE ip.item_id = items.id AND ip.role = 'author' ORDER BY ip.idx LIMIT 1) AS author
          FROM items LEFT JOIN art a ON a.id = items.cover_art_id
          WHERE items.id = ${id} AND items.kind = ${kind} AND items.library_id IN (${list(libraryIds)}) AND ${VISIBLE}`,
      );
      if (!r) return null;
      return {
        type: "book",
        id,
        kind: kind === "sermon" ? "sermon" : "book",
        libraryId: r.library_id,
        durationMs: r.duration_ms,
        title: r.title.slice(0, 300),
        subtitle: clip(r.author, 300),
        coverHash: r.hash,
      };
    },
  };
}

export type Targets = ReturnType<typeof createTargets>;
