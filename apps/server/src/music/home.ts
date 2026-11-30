import type {
  AlbumSummary,
  ContextTile,
  MusicHomeResponse,
  MusicHomeRow,
  TrackSummary,
} from "@soundbucket/api";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { hashSeed, idList, mulberry32, shuffled } from "./rng.js";
import type { MusicScope, MusicService } from "./service.js";
import { ALBUM_VISIBLE, TRACK_VISIBLE } from "./visibility.js";

const DAY_MS = 86_400_000;
export const HOME_CACHE_MS = 60_000;
export const HOME_LIMITS = { recent: 12, jumpBack: 12, topMonth: 25, added: 20, rediscover: 25 };
/** A row with fewer items is left out (except "Recently added"). */
export const HOME_MIN_ITEMS = 3;

interface Entry {
  at: number;
  key: string;
  value: MusicHomeResponse;
}

const scoped = (scope: MusicScope) =>
  sql`t.library_id IN (${idList(scope.libraryIds)}) AND ${TRACK_VISIBLE}`;
const PLAYS = sql`FROM play_history ph JOIN tracks t ON t.id = ph.target_id JOIN files tf ON tf.id = t.file_id`;

/** The hot queries, exported so the plan test can run `EXPLAIN QUERY PLAN` on exactly what runs. */
export const homeSql = {
  recent: (userId: string, scope: MusicScope, t0: number) =>
    sql`SELECT CASE WHEN ph.context_id IS NULL OR ph.context_type IS NULL THEN 'album' ELSE ph.context_type END AS ctype,
        CASE WHEN ph.context_id IS NULL OR ph.context_type IS NULL THEN t.album_item_id ELSE ph.context_id END AS cid,
        max(ph.started_at) AS at
        ${PLAYS}
        WHERE ph.user_id = ${userId} AND ph.target_type = 'track' AND ph.started_at > ${t0 - 30 * DAY_MS}
          AND (ph.context_type IS NULL OR ph.context_type <> 'radio') AND ${scoped(scope)}
        GROUP BY ctype, cid ORDER BY at DESC LIMIT 40`,
  jumpBack: (userId: string, scope: MusicScope, t0: number) =>
    sql`SELECT t.album_item_id AS id, count(*) AS n, max(ph.started_at) AS last
        ${PLAYS}
        WHERE ph.user_id = ${userId} AND ph.target_type = 'track' AND ph.started_at > ${t0 - 60 * DAY_MS} AND ${scoped(scope)}
        GROUP BY t.album_item_id
        HAVING count(*) >= 3 AND max(ph.started_at) <= ${t0 - 7 * DAY_MS}
        ORDER BY n DESC, last DESC, id LIMIT ${HOME_LIMITS.jumpBack}`,
  topMonth: (userId: string, scope: MusicScope, t0: number) =>
    sql`SELECT ph.target_id AS id, count(*) AS n, max(ph.started_at) AS last
          ${PLAYS}
          WHERE ph.user_id = ${userId} AND ph.target_type = 'track' AND ph.started_at > ${t0 - 30 * DAY_MS} AND ${scoped(scope)}
          GROUP BY ph.target_id HAVING count(*) >= 2
          ORDER BY n DESC, last DESC, id LIMIT ${HOME_LIMITS.topMonth}`,
  rediscover: (userId: string, scope: MusicScope, t0: number) =>
    sql`SELECT t.id FROM (
            SELECT track_id AS id FROM track_likes WHERE user_id = ${userId}
            UNION
            SELECT target_id AS id FROM play_history WHERE user_id = ${userId} AND target_type = 'track' GROUP BY target_id HAVING count(*) >= 5
          ) c JOIN tracks t ON t.id = c.id JOIN files tf ON tf.id = t.file_id
          WHERE ${scoped(scope)}
            AND NOT EXISTS (SELECT 1 FROM play_history rp WHERE rp.user_id = ${userId} AND rp.target_type = 'track' AND rp.target_id = t.id AND rp.started_at > ${t0 - 90 * DAY_MS})
          ORDER BY t.id LIMIT 5000`,
};

/**
 * The five music home rows of one member, built from their own play history and likes, always in
 * their scope. "In the last N days" means `started_at > now - N days`. Cached per member for 60 s;
 * a play or a like invalidates the member's entry.
 */
export function createHomeService(deps: { db: Db; music: MusicService; now: () => number }) {
  const { db, music, now } = deps;
  const cache = new Map<string, Entry>();

  function recent(userId: string, scope: MusicScope, t0: number): ContextTile[] {
    const rows = db.all<{ ctype: string; cid: string; at: number }>(
      homeSql.recent(userId, scope, t0),
    );
    const albumIds = rows.filter((r) => r.ctype === "album").map((r) => r.cid);
    const albums = new Map(music.albumsByIds(scope, albumIds).map((a) => [a.id, a]));
    const playlistIds = rows.filter((r) => r.ctype === "playlist").map((r) => r.cid);
    const lists = new Map(
      playlistIds.length === 0
        ? []
        : db
            .all<{
              id: string;
              name: string;
              kind: string;
              cover_album_id: string | null;
              cover_hash: string | null;
            }>(
              scope.libraryIds.length === 0
                ? sql`SELECT p.id, p.name, p.kind, p.cover_album_id, NULL AS cover_hash FROM playlists p WHERE p.user_id = ${userId} AND p.id IN (${idList(playlistIds)})`
                : sql`SELECT p.id, p.name, p.kind, p.cover_album_id, art.hash AS cover_hash FROM playlists p LEFT JOIN items ON items.id = p.cover_album_id AND items.library_id IN (${idList(scope.libraryIds)}) AND ${ALBUM_VISIBLE} LEFT JOIN art ON art.id = items.cover_art_id WHERE p.user_id = ${userId} AND p.id IN (${idList(playlistIds)})`,
            )
            .map((p) => [p.id, p]),
    );
    const out: ContextTile[] = [];
    for (const r of rows) {
      if (r.ctype === "album") {
        const a = albums.get(r.cid);
        if (a)
          out.push({
            kind: "album",
            id: a.id,
            title: a.title,
            coverHash: a.coverHash,
            lastPlayedAt: r.at,
          });
      } else if (r.ctype === "playlist") {
        const p = lists.get(r.cid);
        if (p)
          out.push({
            kind: p.kind === "smart" ? "smart" : "playlist",
            id: p.id,
            title: p.name,
            coverHash: p.cover_hash,
            coverAlbumId: p.cover_album_id,
            lastPlayedAt: r.at,
          });
      } else if (r.ctype === "liked") {
        out.push({
          kind: "liked",
          id: "liked",
          title: "Liked Songs",
          coverHash: null,
          lastPlayedAt: r.at,
        });
      }
      if (out.length >= HOME_LIMITS.recent) break;
    }
    return out;
  }

  function jumpBack(userId: string, scope: MusicScope, t0: number): AlbumSummary[] {
    const rows = db.all<{ id: string }>(homeSql.jumpBack(userId, scope, t0));
    const by = new Map(
      music
        .albumsByIds(
          scope,
          rows.map((r) => r.id),
        )
        .map((a) => [a.id, a]),
    );
    return rows.map((r) => by.get(r.id)).filter((a): a is AlbumSummary => a !== undefined);
  }

  function topMonth(userId: string, scope: MusicScope, t0: number): TrackSummary[] {
    const ids = db.all<{ id: string }>(homeSql.topMonth(userId, scope, t0)).map((r) => r.id);
    return music.tracksByIds(scope, ids);
  }

  /** Liked or played >= 5 times ever, nothing in the last 90 days; a shuffle that changes daily. */
  function rediscover(userId: string, scope: MusicScope, t0: number): TrackSummary[] {
    const ids = db.all<{ id: string }>(homeSql.rediscover(userId, scope, t0)).map((r) => r.id);
    const day = Math.floor(t0 / DAY_MS);
    const pick = shuffled(ids, mulberry32(hashSeed(`${userId}:${day}`))).slice(
      0,
      HOME_LIMITS.rediscover,
    );
    return music.tracksByIds(scope, pick);
  }

  function build(userId: string, scope: MusicScope): MusicHomeResponse {
    const rows: MusicHomeRow[] = [];
    if (scope.libraryIds.length > 0) {
      const t0 = now();
      const a = recent(userId, scope, t0);
      if (a.length >= HOME_MIN_ITEMS)
        rows.push({ id: "recent", title: "Recently played", items: a });
      const b = jumpBack(userId, scope, t0);
      if (b.length >= HOME_MIN_ITEMS)
        rows.push({ id: "jump_back", title: "Jump back in", items: b });
      const c = topMonth(userId, scope, t0);
      if (c.length >= HOME_MIN_ITEMS)
        rows.push({ id: "top_month", title: "Most played this month", items: c, playAll: true });
      const d = music.recentAlbums(scope, HOME_LIMITS.added);
      if (d.length > 0) rows.push({ id: "added", title: "Recently added", items: d });
      const e = rediscover(userId, scope, t0);
      if (e.length >= HOME_MIN_ITEMS)
        rows.push({ id: "rediscover", title: "Rediscover", items: e, playAll: true });
    }
    return { rows };
  }

  return {
    get(userId: string, scope: MusicScope): MusicHomeResponse {
      const key = [...scope.libraryIds].sort().join(",");
      const t = now();
      const hit = cache.get(userId);
      if (hit && hit.key === key && t - hit.at < HOME_CACHE_MS) return hit.value;
      const value = build(userId, scope);
      cache.set(userId, { at: t, key, value });
      if (cache.size > 5000) cache.clear();
      return value;
    },
    /** A play or a like changed this member's rows. */
    invalidate(userId: string): void {
      cache.delete(userId);
    },
  };
}

export type HomeService = ReturnType<typeof createHomeService>;
