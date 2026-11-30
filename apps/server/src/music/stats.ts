import type { AlbumSummary, TrackSummary } from "@soundbucket/api";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { idList } from "./rng.js";
import type { MusicScope, MusicService } from "./service.js";
import { TRACK_VISIBLE } from "./visibility.js";

const DAY_MS = 86_400_000;

export type StatsPeriod = "7d" | "30d" | "90d" | "365d" | "all";
const PERIOD_DAYS: Record<Exclude<StatsPeriod, "all">, number> = {
  "7d": 7,
  "30d": 30,
  "90d": 90,
  "365d": 365,
};

export interface ListeningStats {
  period: StatsPeriod;
  since: number | null;
  plays: number;
  listenedMs: number;
  topTracks: { track: TrackSummary; plays: number }[];
  topArtists: { id: string; name: string; plays: number }[];
  topAlbums: { album: AlbumSummary; plays: number }[];
  topGenres: { id: string; name: string; plays: number }[];
}

export interface RecentPlay {
  playId: number;
  at: number;
  listenedMs: number;
  contextType: string | null;
  contextId: string | null;
  track: TrackSummary;
}

/**
 * A member's own listening numbers from `play_history`, always inside their music scope and over
 * visible tracks (the same rules as the home rows). Read-only.
 */
export function createStatsService(deps: { db: Db; music: MusicService; now: () => number }) {
  const { db, music, now } = deps;
  const FROM = sql`FROM play_history ph JOIN tracks t ON t.id = ph.target_id JOIN files tf ON tf.id = t.file_id`;
  const where = (userId: string, scope: MusicScope, since: number) =>
    sql`ph.user_id = ${userId} AND ph.target_type = 'track' AND ph.started_at > ${since} AND t.library_id IN (${idList(scope.libraryIds)}) AND ${TRACK_VISIBLE}`;

  return {
    listening(
      userId: string,
      scope: MusicScope,
      period: StatsPeriod,
      topLimit: number,
    ): ListeningStats {
      const since = period === "all" ? 0 : now() - PERIOD_DAYS[period] * DAY_MS;
      const base: ListeningStats = {
        period,
        since: period === "all" ? null : since,
        plays: 0,
        listenedMs: 0,
        topTracks: [],
        topArtists: [],
        topAlbums: [],
        topGenres: [],
      };
      if (scope.libraryIds.length === 0) return base;
      const w = where(userId, scope, since);
      const agg = db.get<{ n: number; ms: number | null }>(
        sql`SELECT count(*) AS n, sum(ph.listened_ms) AS ms ${FROM} WHERE ${w}`,
      );
      base.plays = agg?.n ?? 0;
      base.listenedMs = agg?.ms ?? 0;
      if (base.plays === 0) return base;

      const tracks = db.all<{ id: string; n: number }>(
        sql`SELECT ph.target_id AS id, count(*) AS n ${FROM} WHERE ${w} GROUP BY ph.target_id ORDER BY n DESC, max(ph.started_at) DESC, id LIMIT ${topLimit}`,
      );
      const trackById = new Map(
        music
          .tracksByIds(
            scope,
            tracks.map((r) => r.id),
          )
          .map((t) => [t.id, t]),
      );
      base.topTracks = tracks.flatMap((r) => {
        const track = trackById.get(r.id);
        return track ? [{ track, plays: r.n }] : [];
      });

      const albums = db.all<{ id: string; n: number }>(
        sql`SELECT t.album_item_id AS id, count(*) AS n ${FROM} WHERE ${w} GROUP BY t.album_item_id ORDER BY n DESC, max(ph.started_at) DESC, id LIMIT ${topLimit}`,
      );
      const albumById = new Map(
        music
          .albumsByIds(
            scope,
            albums.map((r) => r.id),
          )
          .map((a) => [a.id, a]),
      );
      base.topAlbums = albums.flatMap((r) => {
        const album = albumById.get(r.id);
        return album ? [{ album, plays: r.n }] : [];
      });

      base.topArtists = db
        .all<{ id: string; name: string; n: number }>(
          sql`SELECT a.id, a.name, count(*) AS n ${FROM} JOIN track_artists ta ON ta.track_id = t.id JOIN artists a ON a.id = ta.artist_id WHERE ${w} GROUP BY a.id ORDER BY n DESC, a.name, a.id LIMIT ${topLimit}`,
        )
        .map((r) => ({ id: r.id, name: r.name, plays: r.n }));

      base.topGenres = db
        .all<{ id: string; name: string; n: number }>(
          sql`SELECT g.id, g.name, count(*) AS n ${FROM} JOIN track_genres tg ON tg.track_id = t.id JOIN genres g ON g.id = tg.genre_id WHERE ${w} GROUP BY g.id ORDER BY n DESC, g.name, g.id LIMIT ${topLimit}`,
        )
        .map((r) => ({ id: r.id, name: r.name, plays: r.n }));
      return base;
    },

    /** Newest plays first. */
    recent(
      userId: string,
      scope: MusicScope,
      q: { limit: number; offset: number },
    ): { plays: RecentPlay[]; total: number } {
      if (scope.libraryIds.length === 0) return { plays: [], total: 0 };
      const w = where(userId, scope, 0);
      const total = db.get<{ n: number }>(sql`SELECT count(*) AS n ${FROM} WHERE ${w}`)?.n ?? 0;
      const rows = db.all<{
        id: number;
        track_id: string;
        at: number;
        ms: number;
        ctype: string | null;
        cid: string | null;
      }>(
        sql`SELECT ph.id, ph.target_id AS track_id, ph.started_at AS at, ph.listened_ms AS ms, ph.context_type AS ctype, ph.context_id AS cid ${FROM} WHERE ${w} ORDER BY ph.started_at DESC, ph.id DESC LIMIT ${q.limit} OFFSET ${q.offset}`,
      );
      const byId = new Map(
        music
          .tracksByIds(
            scope,
            rows.map((r) => r.track_id),
          )
          .map((t) => [t.id, t]),
      );
      return {
        total,
        plays: rows.flatMap((r) => {
          const track = byId.get(r.track_id);
          return track
            ? [
                {
                  playId: r.id,
                  at: r.at,
                  listenedMs: r.ms,
                  contextType: r.ctype,
                  contextId: r.cid,
                  track,
                },
              ]
            : [];
        }),
      };
    },
  };
}

export type StatsService = ReturnType<typeof createStatsService>;
