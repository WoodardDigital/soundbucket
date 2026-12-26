import type { LikeIdsResponse, LikesBulkResponse, LikesResponse } from "@soundbucket/api";
import { type SQL, sql } from "drizzle-orm";
import { type Db, immediate } from "../db/client.js";
import { chunks, idList, MusicError } from "./rng.js";
import type { MusicScope, MusicService } from "./service.js";
import { TRACK_VISIBLE } from "./visibility.js";

export type LikeSort = "liked" | "title" | "artist" | "album";

export interface LikesDeps {
  db: Db;
  music: MusicService;
  now: () => number;
  /** `SB_LIKES_MAX`. */
  max: number;
  /** A member's Liked Songs changed (home cache, metrics). */
  onWrite?: (userId: string, op: "like" | "unlike") => void;
}

/** Per-member likes. Every read applies the member's scope and track visibility in SQL. */
export function createLikesService(deps: LikesDeps) {
  const { db, music, now, max } = deps;
  const dir = (order: "asc" | "desc" | undefined, def: "asc" | "desc") =>
    sql.raw((order ?? def).toUpperCase());

  const scoped = (scope: MusicScope) =>
    sql`t.library_id IN (${idList(scope.libraryIds)}) AND ${TRACK_VISIBLE}`;
  const FROM = sql`FROM track_likes tl JOIN tracks t ON t.id = tl.track_id JOIN files tf ON tf.id = t.file_id JOIN items i ON i.id = t.album_item_id`;

  const count = (userId: string): number =>
    db.get<{ n: number }>(sql`SELECT count(*) AS n FROM track_likes WHERE user_id = ${userId}`)
      ?.n ?? 0;

  const updatedAt = (userId: string): number | null =>
    db.get<{ u: number | null }>(sql`SELECT likes_updated_at AS u FROM users WHERE id = ${userId}`)
      ?.u ?? null;

  function reachable(scope: MusicScope, ids: string[]): Set<string> {
    const out = new Set<string>();
    if (scope.libraryIds.length === 0) return out;
    for (const part of chunks(ids)) {
      for (const r of db.all<{ id: string }>(
        // `+`: look the ids up by primary key, never by scanning the library (see trackScopeById).
        sql`SELECT t.id FROM tracks t JOIN files tf ON tf.id = t.file_id WHERE t.id IN (${idList(part)}) AND +t.library_id IN (${idList(scope.libraryIds)}) AND ${TRACK_VISIBLE}`,
      ))
        out.add(r.id);
    }
    return out;
  }

  return {
    /** Idempotent. `null` when the track is not reachable. */
    like(userId: string, scope: MusicScope, trackId: string): { likedAt: number } | null {
      if (!music.trackFile(scope.libraryIds, trackId)) return null;
      const result = immediate(db, (tx) => {
        const have = tx.get<{ liked_at: number }>(
          sql`SELECT liked_at FROM track_likes WHERE user_id = ${userId} AND track_id = ${trackId}`,
        );
        if (have) return { likedAt: have.liked_at, added: false };
        const n =
          tx.get<{ n: number }>(
            sql`SELECT count(*) AS n FROM track_likes WHERE user_id = ${userId}`,
          )?.n ?? 0;
        if (n >= max) throw new MusicError(409, "likes_full", "too many liked songs");
        const t = now();
        tx.run(
          sql`INSERT INTO track_likes (user_id, track_id, liked_at) VALUES (${userId}, ${trackId}, ${t})`,
        );
        tx.run(sql`UPDATE users SET likes_updated_at = ${t} WHERE id = ${userId}`);
        return { likedAt: t, added: true };
      });
      if (result.added) deps.onWrite?.(userId, "like");
      return { likedAt: result.likedAt };
    },

    /** Idempotent; works for a track the member can no longer reach. */
    unlike(userId: string, trackId: string): void {
      const changed = immediate(db, (tx) => {
        const r = tx.run(
          sql`DELETE FROM track_likes WHERE user_id = ${userId} AND track_id = ${trackId}`,
        );
        if (r.changes > 0)
          tx.run(sql`UPDATE users SET likes_updated_at = ${now()} WHERE id = ${userId}`);
        return r.changes > 0;
      });
      if (changed) deps.onWrite?.(userId, "unlike");
    },

    /** Like or unlike many. Unreachable ids are skipped when liking; the whole call fails over the limit. */
    bulk(userId: string, scope: MusicScope, ids: string[], liked: boolean): LikesBulkResponse {
      const unique = [...new Set(ids)];
      let changed = 0;
      let skipped = 0;
      if (liked) {
        const ok = reachable(scope, unique);
        skipped = unique.length - ok.size;
        const t = now();
        changed = immediate(db, (tx) => {
          const have = new Set<string>();
          for (const part of chunks([...ok])) {
            for (const r of tx.all<{ track_id: string }>(
              sql`SELECT track_id FROM track_likes WHERE user_id = ${userId} AND track_id IN (${idList(part)})`,
            ))
              have.add(r.track_id);
          }
          const add = [...ok].filter((id) => !have.has(id));
          const n =
            tx.get<{ n: number }>(
              sql`SELECT count(*) AS n FROM track_likes WHERE user_id = ${userId}`,
            )?.n ?? 0;
          if (n + add.length > max) throw new MusicError(409, "likes_full", "too many liked songs");
          for (const id of add)
            tx.run(
              sql`INSERT INTO track_likes (user_id, track_id, liked_at) VALUES (${userId}, ${id}, ${t})`,
            );
          if (add.length > 0)
            tx.run(sql`UPDATE users SET likes_updated_at = ${t} WHERE id = ${userId}`);
          return add.length;
        });
      } else {
        const t = now();
        changed = immediate(db, (tx) => {
          let n = 0;
          for (const part of chunks(unique))
            n += tx.run(
              sql`DELETE FROM track_likes WHERE user_id = ${userId} AND track_id IN (${idList(part)})`,
            ).changes;
          if (n > 0) tx.run(sql`UPDATE users SET likes_updated_at = ${t} WHERE id = ${userId}`);
          return n;
        });
      }
      if (changed > 0) deps.onWrite?.(userId, liked ? "like" : "unlike");
      return { changed, skipped, updatedAt: updatedAt(userId) };
    },

    list(
      userId: string,
      scope: MusicScope,
      q: { sort?: LikeSort; order?: "asc" | "desc"; limit: number; offset: number },
    ): LikesResponse {
      const total = count(userId);
      if (scope.libraryIds.length === 0)
        return {
          tracks: [],
          total: 0,
          unavailableCount: total,
          updatedAt: updatedAt(userId),
          durationMs: 0,
        };
      const where = sql`tl.user_id = ${userId} AND ${scoped(scope)}`;
      const agg = db.get<{ n: number; d: number }>(
        sql`SELECT count(*) AS n, coalesce(sum(t.duration_ms), 0) AS d ${FROM} WHERE ${where}`,
      );
      const sort = q.sort ?? "liked";
      let order: SQL;
      if (sort === "title") order = sql`t.sort_title ${dir(q.order, "asc")}, t.id`;
      else if (sort === "album")
        order = sql`i.sort_title ${dir(q.order, "asc")}, t.disc, (t.number IS NULL), t.number, t.id`;
      else if (sort === "artist")
        order = sql`(SELECT a2.sort_name FROM track_artists ta JOIN artists a2 ON a2.id = ta.artist_id WHERE ta.track_id = t.id ORDER BY ta.idx LIMIT 1) ${dir(q.order, "asc")}, i.sort_title, t.disc, t.number, t.id`;
      else order = sql`tl.liked_at ${dir(q.order, "desc")}, t.id`;
      const ids = db
        .all<{ id: string }>(
          sql`SELECT t.id ${FROM} WHERE ${where} ORDER BY ${order} LIMIT ${q.limit} OFFSET ${q.offset}`,
        )
        .map((r) => r.id);
      return {
        tracks: music.tracksByIds(scope, ids),
        total: agg?.n ?? 0,
        unavailableCount: Math.max(0, total - (agg?.n ?? 0)),
        updatedAt: updatedAt(userId),
        durationMs: agg?.d ?? 0,
      };
    },

    /** Every liked id in scope, newest first, at most `SB_LIKES_MAX`. */
    ids(userId: string, scope: MusicScope): LikeIdsResponse {
      if (scope.libraryIds.length === 0) return { ids: [], updatedAt: updatedAt(userId) };
      const ids = db
        .all<{ id: string }>(
          sql`SELECT t.id ${FROM} WHERE tl.user_id = ${userId} AND ${scoped(scope)} ORDER BY tl.liked_at DESC, t.id LIMIT ${max}`,
        )
        .map((r) => r.id);
      return { ids, updatedAt: updatedAt(userId) };
    },

    /** The "Liked Songs" system entry of `GET /api/playlists?system=1`. */
    summary(userId: string, scope: MusicScope) {
      const agg =
        scope.libraryIds.length === 0
          ? undefined
          : db.get<{ n: number; d: number }>(
              sql`SELECT count(*) AS n, coalesce(sum(t.duration_ms), 0) AS d ${FROM} WHERE tl.user_id = ${userId} AND ${scoped(scope)}`,
            );
      return {
        id: "liked",
        name: "Liked Songs",
        kind: "liked" as const,
        trackCount: agg?.n ?? 0,
        durationMs: agg?.d ?? 0,
        updatedAt: updatedAt(userId) ?? 0,
      };
    },

    /** Total rows (the `sb_likes` gauge). */
    total(): number {
      return db.get<{ n: number }>(sql`SELECT count(*) AS n FROM track_likes`)?.n ?? 0;
    },
  };
}

export type LikesService = ReturnType<typeof createLikesService>;
