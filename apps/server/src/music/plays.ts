import type { PlayPut, ShortcutTile } from "@soundbucket/api";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { VISIBLE } from "../items/visibility.js";
import { clampClientTime, MAX_LISTENED_MS, ProgressInputError } from "../progress/lww.js";
import { trackSnapshot } from "../progress/play-snapshot.js";
import type { UsageEstimator } from "../usage/estimate.js";
import type { PlaylistService } from "./playlists.js";
import type { MusicScope, MusicService } from "./service.js";
import { ALBUM_VISIBLE } from "./visibility.js";

export class PlayInputError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PlayInputError";
  }
}

/** Home shortcuts look at this many of the member's newest plays. */
export const SHORTCUT_PLAYS = 2000;

/** Pure: listening time (ms) that counts as one play of a track: `min(minSeconds, 50 % of it)`. */
export const playThresholdMs = (durationMs: number, minSeconds: number): number =>
  Math.min(minSeconds * 1000, durationMs * 0.5);

/** Pure: clamp a reported listening time to `0..6 h`. */
export const clampListened = (ms: number): number => Math.max(0, Math.min(ms, MAX_LISTENED_MS));

export function createPlaysService(deps: {
  db: Db;
  music: MusicService;
  playlists: PlaylistService;
  now: () => number;
  minSeconds: number;
  /** A play was recorded for this member (metrics, home-row cache). */
  onRecorded?: (userId: string) => void;
  /** Admin bandwidth: a recorded play adds its estimated direct-play bytes (absent: not tracked). */
  estimator?: UsageEstimator;
}) {
  const { db, music, playlists, now, minSeconds } = deps;
  const list = (ids: string[]) =>
    sql.join(
      ids.map((i) => sql`${i}`),
      sql`, `,
    );

  return {
    /** Writes one `play_history` row. Nothing else: music has no progress. */
    record(userId: string, scope: MusicScope, body: PlayPut): { recorded: boolean } {
      const track = music.trackFile(scope.libraryIds, body.trackId);
      if (!track) throw new PlayInputError(404, "not_found", "track not found");
      const listened = clampListened(body.listenedMs);
      if (listened < playThresholdMs(track.durationMs, minSeconds))
        throw new PlayInputError(400, "invalid_request", "listenedMs is below the play threshold");
      let startedAt: number;
      try {
        startedAt = clampClientTime(body.startedAt, now());
      } catch (err) {
        if (err instanceof ProgressInputError)
          throw new PlayInputError(400, "invalid_request", err.message);
        throw err;
      }
      // A context the caller cannot see is stored as null (it never leaks and never errors).
      let contextType = body.contextType;
      let contextId = body.contextId;
      if (contextType === "radio") {
        // Radio has no row to check; any id is kept (it never becomes a shortcut tile).
        contextId = contextId ?? "radio";
      } else if (contextType === "liked") {
        contextId = "liked";
      } else if (contextType && contextId) {
        const ok =
          contextType === "album"
            ? music.albumVisible(scope.libraryIds, contextId)
            : playlists.ownsPlaylist(userId, contextId);
        if (!ok) {
          contextType = null;
          contextId = null;
        }
      } else {
        contextType = null;
        contextId = null;
      }
      const snap = trackSnapshot(db, body.trackId);
      const r = db.run(
        sql`INSERT OR IGNORE INTO play_history (user_id, target_type, target_id, started_at, listened_ms, device_id, context_type, context_id, client_id, title, artist, album, album_artist, genre, duration_ms, library_id) VALUES (${userId}, 'track', ${body.trackId}, ${startedAt}, ${listened}, ${body.deviceId}, ${contextType}, ${contextId}, ${body.clientId}, ${snap.title}, ${snap.artist}, ${snap.album}, ${snap.albumArtist}, ${snap.genre}, ${snap.durationMs ?? track.durationMs}, ${snap.libraryId ?? track.libraryId})`,
      );
      const recorded = r.changes > 0;
      if (recorded) {
        deps.onRecorded?.(userId);
        deps.estimator?.play(userId, track, listened, body.streamed);
      }
      return { recorded };
    },

    /** Up to four recently touched albums, playlists and books, newest first. */
    shortcuts(
      userId: string,
      scope: MusicScope,
      allLibraryIds: string[],
      limit = 4,
    ): ShortcutTile[] {
      if (allLibraryIds.length === 0) return [];
      const tiles: (ShortcutTile & { at: number })[] = [];
      const ctx = db.all<{ context_type: string; context_id: string; at: number }>(
        // Group only the member's newest plays (index order, no full-history GROUP BY): history is
        // kept for years and the most recent contexts are all among them. Nothing is deleted.
        sql`SELECT context_type, context_id, max(started_at) AS at FROM (SELECT context_type, context_id, started_at FROM play_history WHERE user_id = ${userId} ORDER BY started_at DESC LIMIT ${SHORTCUT_PLAYS}) WHERE context_id IS NOT NULL AND context_type IS NOT NULL AND context_type <> 'radio' GROUP BY context_type, context_id ORDER BY at DESC LIMIT 30`,
      );
      const albumAt = new Map(
        ctx.filter((c) => c.context_type === "album").map((c) => [c.context_id, c.at]),
      );
      for (const a of music.albumsByIds(scope, [...albumAt.keys()]))
        tiles.push({
          kind: "album",
          id: a.id,
          title: a.title,
          coverHash: a.coverHash,
          at: albumAt.get(a.id) ?? 0,
        });
      const liked = ctx.find((c) => c.context_type === "liked");
      if (liked)
        tiles.push({
          kind: "liked",
          id: "liked",
          title: "Liked Songs",
          coverHash: null,
          at: liked.at,
        });
      const plIds = ctx.filter((c) => c.context_type === "playlist");
      if (plIds.length > 0) {
        const at = new Map(plIds.map((c) => [c.context_id, c.at]));
        // The chosen cover album's art, only while that album is visible in the caller's scope.
        const ids = list([...at.keys()]);
        for (const p of db.all<{
          id: string;
          name: string;
          cover_album_id: string | null;
          cover_hash: string | null;
        }>(
          scope.libraryIds.length === 0
            ? sql`SELECT p.id, p.name, p.cover_album_id, NULL AS cover_hash FROM playlists p WHERE p.user_id = ${userId} AND p.id IN (${ids})`
            : sql`SELECT p.id, p.name, p.cover_album_id, art.hash AS cover_hash FROM playlists p LEFT JOIN items ON items.id = p.cover_album_id AND items.library_id IN (${list(scope.libraryIds)}) AND ${ALBUM_VISIBLE} LEFT JOIN art ON art.id = items.cover_art_id WHERE p.user_id = ${userId} AND p.id IN (${ids})`,
        ))
          tiles.push({
            kind: "playlist",
            id: p.id,
            title: p.name,
            coverHash: p.cover_hash,
            coverAlbumId: p.cover_hash ? p.cover_album_id : null,
            at: at.get(p.id) ?? 0,
          });
      }
      // Sermons are their own section: they get a `sermon` tile, never a book tile.
      for (const b of db.all<{
        id: string;
        title: string;
        hash: string | null;
        at: number;
        sermon: number;
      }>(
        sql`SELECT items.id, items.title, a.hash AS hash, p.client_updated_at AS at, (items.kind = 'sermon') AS sermon FROM progress p JOIN items ON items.id = p.target_id LEFT JOIN art a ON a.id = items.cover_art_id WHERE p.user_id = ${userId} AND p.target_type = 'book' AND items.library_id IN (${list(allLibraryIds)}) AND ${VISIBLE} ORDER BY p.client_updated_at DESC LIMIT ${limit}`,
      ))
        tiles.push({
          kind: b.sermon === 1 ? "sermon" : "book",
          id: b.id,
          title: b.title,
          coverHash: b.hash,
          at: b.at,
        });
      return tiles
        .sort((x, y) => y.at - x.at)
        .slice(0, limit)
        .map(({ at: _at, ...t }) => t);
    },
  };
}

export type PlaysService = ReturnType<typeof createPlaysService>;
