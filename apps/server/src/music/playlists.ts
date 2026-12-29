import { createHash, randomUUID } from "node:crypto";
import {
  type PlaylistDetail,
  type PlaylistSummary,
  type SmartRules,
  SmartRules as SmartRulesSchema,
  type TrackSummary,
} from "@soundbucket/api";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { changeMark, type Db, immediate } from "../db/client.js";
import { type Random, systemRandom } from "./rng.js";
import type { MusicScope, MusicService } from "./service.js";
import { assertRulesInScope, bind, compile } from "./smart-rules.js";
import { ALBUM_VISIBLE, TRACK_VISIBLE } from "./visibility.js";

export class PlaylistError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PlaylistError";
  }
}

/** Longest a smart playlist's list summary (count, duration) is reused while the database is unchanged. */
export const SMART_SUMMARY_CACHE_MS = 30_000;

export interface PlaylistLimits {
  maxPerUser: number;
  maxTracks: number;
}

const list = (ids: string[]) =>
  sql.join(
    ids.map((i) => sql`${i}`),
    sql`, `,
  );

/** Pure: split a requested id list into the ids to append and a skipped count. */
export function planAppend(
  requested: string[],
  existing: Set<string>,
  reachable: Set<string>,
): { add: string[]; skipped: number } {
  const seen = new Set<string>();
  const add: string[] = [];
  for (const id of requested) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (existing.has(id) || !reachable.has(id)) continue;
    add.push(id);
  }
  return { add, skipped: requested.length - add.length };
}

/** Pure: a reorder request must be exactly the current entries (each once), in any order. */
export function isExactOrder(current: string[], requested: string[]): boolean {
  if (current.length !== requested.length) return false;
  const have = new Set(current);
  const seen = new Set<string>();
  for (const id of requested) {
    if (!have.has(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

/** Pure: a short stable hash of an ordered track id list (a smart playlist's `contentHash`). */
export const contentHashOf = (ids: string[]): string =>
  createHash("sha256").update(ids.join("\n")).digest("hex").slice(0, 16);

interface AddBody {
  trackIds?: string[];
  albumId?: string;
  albumIds?: string[];
  rules?: SmartRules;
}

interface PlaylistRow {
  id: string;
  name: string;
  kind: "manual" | "smart";
  rules_json: string | null;
  cover_album_id: string | null;
  /** Null: never set. 0: turned off. 1: on. */
  tag_play: number | null;
  /** Set by the list queries (LEFT JOIN); absent on single-row reads, which look it up. */
  cover_hash?: string | null;
  created_at: number;
  updated_at: number;
}

const COLS = sql.raw(
  "p.id, p.name, p.kind, p.rules_json, p.cover_album_id, p.tag_play, p.created_at, p.updated_at",
);

/** What `rules_json` stores: the rules plus the seed of the `random` sort. */
const StoredRules = SmartRulesSchema.extend({ seed: z.number().int().default(0) });

/** `tagPlay` for the owner's detail: left out until the owner has set it once. */
const tagPlayOf = (row: PlaylistRow) =>
  row.tag_play === null ? {} : { tagPlay: row.tag_play === 1 };

const SMART_PREVIEW_TRACKS = 50;
const smartRefused = () =>
  new PlaylistError(409, "smart_playlist", "a smart playlist cannot be edited track by track");

export function createPlaylistService(deps: {
  db: Db;
  music: MusicService;
  now: () => number;
  limits: PlaylistLimits;
  /** Seeds for the `random` sort (default: the OS CSPRNG). */
  rng?: Random;
  /** Called with the seconds one smart-playlist evaluation took (a metric). */
  onSmartEval?: (seconds: number) => void;
  /** Monotonic milliseconds for timing (default `performance.now`). */
  timer?: () => number;
}) {
  const { db, music, now, limits } = deps;
  const rng = deps.rng ?? systemRandom;
  const timer = deps.timer ?? (() => performance.now());

  const owned = (userId: string, id: string): PlaylistRow | undefined =>
    db.get<PlaylistRow>(
      sql`SELECT ${COLS} FROM playlists p WHERE p.id = ${id} AND p.user_id = ${userId}`,
    ) ?? undefined;

  const entryIds = (playlistId: string): string[] =>
    db
      .all<{ track_id: string }>(
        sql`SELECT track_id FROM playlist_tracks WHERE playlist_id = ${playlistId} ORDER BY position`,
      )
      .map((r) => r.track_id);

  const reachableIds = (scope: MusicScope, ids: string[]): Set<string> => {
    const out = new Set<string>();
    if (scope.libraryIds.length === 0) return out;
    for (let i = 0; i < ids.length; i += 400) {
      const part = ids.slice(i, i + 400);
      // `+`: primary-key lookups, never a library scan (see trackScopeById in service.ts).
      for (const r of db.all<{ id: string }>(
        sql`SELECT t.id FROM tracks t JOIN files tf ON tf.id = t.file_id WHERE t.id IN (${list(part)}) AND +t.library_id IN (${list(scope.libraryIds)}) AND ${TRACK_VISIBLE}`,
      ))
        out.add(r.id);
    }
    return out;
  };

  function validName(raw: string): string {
    const name = raw.trim();
    if (name.length < 1 || name.length > 100)
      throw new PlaylistError(400, "invalid_name", "name must be 1 to 100 characters");
    return name;
  }

  const nameTaken = (userId: string, name: string, exceptId?: string): boolean =>
    (db.get<{ n: number }>(
      sql`SELECT count(*) AS n FROM playlists WHERE user_id = ${userId} AND name = ${name} COLLATE NOCASE AND id <> ${exceptId ?? ""}`,
    )?.n ?? 0) > 0;

  const countOf = (userId: string): number =>
    db.get<{ n: number }>(sql`SELECT count(*) AS n FROM playlists WHERE user_id = ${userId}`)?.n ??
    0;

  /** The album's cover hash when the album is still in `scope` and has art, else null. */
  const coverHashOf = (scope: MusicScope, row: PlaylistRow): string | null => {
    if (row.cover_hash !== undefined) return row.cover_hash;
    if (!row.cover_album_id) return null;
    return music.albumCover(scope.libraryIds, row.cover_album_id).hash;
  };
  const coverFields = (scope: MusicScope, row: PlaylistRow) => ({
    coverAlbumId: row.cover_album_id,
    coverHash: coverHashOf(scope, row),
  });

  /** The member's playlists with their cover hash, in the same query (no per-row lookups). */
  const rowsWithCover = (userId: string, scope: MusicScope): PlaylistRow[] =>
    db.all<PlaylistRow>(
      scope.libraryIds.length === 0
        ? sql`SELECT ${COLS}, NULL AS cover_hash FROM playlists p WHERE p.user_id = ${userId} ORDER BY p.updated_at DESC, p.id`
        : sql`SELECT ${COLS}, art.hash AS cover_hash FROM playlists p LEFT JOIN items ON items.id = p.cover_album_id AND items.library_id IN (${list(scope.libraryIds)}) AND ${ALBUM_VISIBLE} LEFT JOIN art ON art.id = items.cover_art_id WHERE p.user_id = ${userId} ORDER BY p.updated_at DESC, p.id`,
    );

  /** Evaluate rules live, in the caller's scope: matching ids, the total match count and the tracks. */
  function runSmart(
    userId: string,
    scope: MusicScope,
    rules: SmartRules,
    seed: number,
  ): { ids: string[]; total: number; tracks: TrackSummary[] } {
    const started = timer();
    const c = compile(rules, scope, userId, now(), seed);
    const ids = db.all<{ id: string }>(bind(c.sql, c.params)).map((r) => r.id);
    const total = db.get<{ n: number }>(bind(c.countSql, c.countParams))?.n ?? 0;
    const tracks = music.tracksByIds(scope, ids);
    deps.onSmartEval?.((timer() - started) / 1000);
    return { ids, total, tracks };
  }

  /**
   * A smart playlist's count and duration for list views: the same compiled match, order and limit
   * as `runSmart`, summed in SQL, without the total count or building track summaries.
   */
  function smartSummary(
    userId: string,
    scope: MusicScope,
    rules: SmartRules,
    seed: number,
  ): { n: number; d: number } {
    // Reused only while nothing was written (a play, a like, a scan or an edit all move the mark),
    // and for at most SMART_SUMMARY_CACHE_MS so time-relative rules ("added in the last 7 days") move on.
    const key = `${userId}|${[...scope.libraryIds].sort().join(",")}|${seed}|${JSON.stringify(rules)}`;
    const mark = changeMark(db);
    const t = now();
    const hit = summaries.get(key);
    if (hit && hit.mark === mark && t - hit.at < SMART_SUMMARY_CACHE_MS) return hit.v;
    const v = evalSmartSummary(userId, scope, rules, seed);
    if (summaries.size >= 500) summaries.clear();
    summaries.set(key, { v, mark, at: t });
    return v;
  }
  const summaries = new Map<string, { v: { n: number; d: number }; mark: string; at: number }>();

  function evalSmartSummary(
    userId: string,
    scope: MusicScope,
    rules: SmartRules,
    seed: number,
  ): { n: number; d: number } {
    const started = timer();
    const c = compile(rules, scope, userId, now(), seed);
    const r = db.get<{ n: number; d: number }>(bind(c.summarySql, c.params));
    deps.onSmartEval?.((timer() - started) / 1000);
    return { n: r?.n ?? 0, d: r?.d ?? 0 };
  }

  const storedOf = (row: PlaylistRow): z.infer<typeof StoredRules> => {
    const parsed = StoredRules.safeParse(row.rules_json ? JSON.parse(row.rules_json) : null);
    if (!parsed.success) throw new PlaylistError(500, "invalid_rules", "stored rules are invalid");
    return parsed.data;
  };
  const rulesOf = ({ seed: _seed, ...rules }: z.infer<typeof StoredRules>): SmartRules => rules;
  const storeJson = (rules: SmartRules, seed: number): string => JSON.stringify({ ...rules, seed });
  const newSeed = (): number => Math.floor(rng() * 2_147_483_647);

  function summary(row: PlaylistRow, userId: string, scope: MusicScope): PlaylistSummary {
    if (row.kind === "smart") {
      const stored = storedOf(row);
      const { n, d } = smartSummary(userId, scope, rulesOf(stored), stored.seed);
      return {
        id: row.id,
        name: row.name,
        kind: "smart",
        trackCount: n,
        durationMs: d,
        updatedAt: row.updated_at,
        ...coverFields(scope, row),
      };
    }
    const agg =
      scope.libraryIds.length === 0
        ? undefined
        : db.get<{ n: number; d: number }>(
            sql`SELECT count(*) AS n, coalesce(sum(t.duration_ms), 0) AS d FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id JOIN files tf ON tf.id = t.file_id WHERE pt.playlist_id = ${row.id} AND t.library_id IN (${list(scope.libraryIds)}) AND ${TRACK_VISIBLE}`,
          );
    return {
      id: row.id,
      name: row.name,
      kind: "manual",
      trackCount: agg?.n ?? 0,
      durationMs: agg?.d ?? 0,
      updatedAt: row.updated_at,
      ...coverFields(scope, row),
    };
  }

  function detail(row: PlaylistRow, userId: string, scope: MusicScope): PlaylistDetail {
    if (row.kind === "smart") {
      const stored = storedOf(row);
      const { ids, tracks } = runSmart(userId, scope, rulesOf(stored), stored.seed);
      return {
        id: row.id,
        name: row.name,
        kind: "smart",
        trackCount: tracks.length,
        durationMs: tracks.reduce((n, t) => n + t.durationMs, 0),
        updatedAt: row.updated_at,
        ...coverFields(scope, row),
        createdAt: row.created_at,
        ...tagPlayOf(row),
        unavailableCount: 0,
        unavailableIds: [],
        rules: rulesOf(stored),
        contentHash: contentHashOf(ids),
        tracks,
      };
    }
    const ids = entryIds(row.id);
    const tracks = music.tracksByIds(scope, ids);
    const have = new Set(tracks.map((t) => t.id));
    const unavailableIds = ids.filter((id) => !have.has(id));
    return {
      id: row.id,
      name: row.name,
      kind: "manual",
      trackCount: tracks.length,
      durationMs: tracks.reduce((n, t) => n + t.durationMs, 0),
      updatedAt: row.updated_at,
      ...coverFields(scope, row),
      createdAt: row.created_at,
      ...tagPlayOf(row),
      unavailableCount: unavailableIds.length,
      unavailableIds,
      tracks,
    };
  }

  /**
   * Resolve `{trackIds}`, `{albumId}` or `{albumIds}` to requested track ids (albums: visible tracks
   * in play order, albums in the order given). An unknown or hidden album fails the whole request.
   */
  function requested(scope: MusicScope, body: AddBody): string[] {
    const albums = body.albumIds ?? (body.albumId !== undefined ? [body.albumId] : null);
    if (albums) {
      return albums.flatMap((albumId) => {
        const ids = music.albumTrackIds(scope, albumId);
        if (!ids) throw new PlaylistError(404, "not_found", "album not found");
        return ids;
      });
    }
    return body.trackIds ?? [];
  }

  /** Append inside a transaction; returns how many were added. */
  function append(
    tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
    playlistId: string,
    ids: string[],
    t: number,
  ): void {
    const base =
      tx.get<{ n: number }>(
        sql`SELECT count(*) AS n FROM playlist_tracks WHERE playlist_id = ${playlistId}`,
      )?.n ?? 0;
    ids.forEach((id, i) => {
      tx.run(
        sql`INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES (${playlistId}, ${id}, ${base + i}, ${t})`,
      );
    });
  }

  const isUnique = (err: unknown) => err instanceof Error && /UNIQUE/.test(err.message);
  const taken = () =>
    new PlaylistError(409, "name_taken", "you already have a playlist with that name");

  return {
    list(userId: string, scope: MusicScope, trackId?: string): PlaylistSummary[] {
      const rows = rowsWithCover(userId, scope);
      const contains = new Set(
        trackId
          ? db
              .all<{ playlist_id: string }>(
                sql`SELECT pt.playlist_id FROM playlist_tracks pt JOIN playlists p ON p.id = pt.playlist_id WHERE p.user_id = ${userId} AND pt.track_id = ${trackId}`,
              )
              .map((r) => r.playlist_id)
          : [],
      );
      return rows.map((r) => {
        const s = summary(r, userId, scope);
        return trackId ? { ...s, containsTrack: contains.has(r.id) } : s;
      });
    },

    create(
      userId: string,
      scope: MusicScope,
      body: AddBody & { name: string },
    ): PlaylistDetail & { skipped: number } {
      const name = validName(body.name);
      if (body.rules) {
        assertRulesInScope(body.rules, scope);
        if (countOf(userId) >= limits.maxPerUser)
          throw new PlaylistError(409, "playlist_limit", "playlist limit reached");
        if (nameTaken(userId, name)) throw taken();
        const id = randomUUID();
        const t = now();
        try {
          db.run(
            sql`INSERT INTO playlists (id, user_id, name, kind, rules_json, created_at, updated_at) VALUES (${id}, ${userId}, ${name}, 'smart', ${storeJson(body.rules, newSeed())}, ${t}, ${t})`,
          );
        } catch (err) {
          if (isUnique(err)) throw taken();
          throw err;
        }
        return { ...detail(owned(userId, id) as PlaylistRow, userId, scope), skipped: 0 };
      }
      const ids = requested(scope, body);
      if (countOf(userId) >= limits.maxPerUser)
        throw new PlaylistError(409, "playlist_limit", "playlist limit reached");
      if (nameTaken(userId, name)) throw taken();
      const plan = planAppend(ids, new Set(), reachableIds(scope, ids));
      if (plan.add.length > limits.maxTracks)
        throw new PlaylistError(409, "playlist_full", "too many tracks for one playlist");
      const id = randomUUID();
      const t = now();
      try {
        immediate(db, (tx) => {
          tx.run(
            sql`INSERT INTO playlists (id, user_id, name, created_at, updated_at) VALUES (${id}, ${userId}, ${name}, ${t}, ${t})`,
          );
          append(tx, id, plan.add, t);
        });
      } catch (err) {
        if (isUnique(err)) throw taken();
        throw err;
      }
      return {
        ...detail(owned(userId, id) as PlaylistRow, userId, scope),
        skipped: plan.skipped,
      };
    },

    get(userId: string, scope: MusicScope, id: string): PlaylistDetail | null {
      const row = owned(userId, id);
      return row ? detail(row, userId, scope) : null;
    },

    /**
     * Rename, (smart only) replace the rules and/or set (`string`) or clear (`null`) the cover album.
     * A cover album must exist in the caller's scope, else 400 `invalid_cover` (like `invalid_rules`).
     * `null`: not the caller's playlist.
     */
    update(
      userId: string,
      scope: MusicScope,
      id: string,
      patch: { name?: string; rules?: SmartRules; coverAlbumId?: string | null },
    ): PlaylistSummary | null {
      const row = owned(userId, id);
      if (!row) return null;
      if (patch.rules && row.kind !== "smart")
        throw new PlaylistError(409, "not_smart_playlist", "only smart playlists have rules");
      const name = patch.name !== undefined ? validName(patch.name) : row.name;
      if (patch.name !== undefined && nameTaken(userId, name, id)) throw taken();
      if (patch.rules) assertRulesInScope(patch.rules, scope);
      if (
        typeof patch.coverAlbumId === "string" &&
        !music.albumCover(scope.libraryIds, patch.coverAlbumId).found
      )
        throw new PlaylistError(400, "invalid_cover", "that album is not available to you");
      const coverAlbumId =
        patch.coverAlbumId === undefined ? row.cover_album_id : patch.coverAlbumId;
      const t = now();
      const rulesJson = patch.rules ? storeJson(patch.rules, storedOf(row).seed) : row.rules_json;
      try {
        db.run(
          sql`UPDATE playlists SET name = ${name}, rules_json = ${rulesJson}, cover_album_id = ${coverAlbumId}, updated_at = ${t} WHERE id = ${id}`,
        );
      } catch (err) {
        if (isUnique(err)) throw taken();
        throw err;
      }
      return summary(
        {
          ...row,
          name,
          rules_json: rulesJson,
          cover_album_id: coverAlbumId,
          cover_hash: undefined,
          updated_at: t,
        },
        userId,
        scope,
      );
    },

    rename(userId: string, scope: MusicScope, id: string, name: string): PlaylistSummary | null {
      return this.update(userId, scope, id, { name });
    },

    /** The caller's playlist row without evaluating smart rules (deleting must work even when they are broken). */
    ownedRef(userId: string, id: string): { id: string; name: string; kind: string } | null {
      const row = owned(userId, id);
      return row ? { id: row.id, name: row.name, kind: row.kind } : null;
    },

    delete(userId: string, id: string): void {
      db.run(sql`DELETE FROM playlists WHERE id = ${id} AND user_id = ${userId}`);
    },

    addTracks(
      userId: string,
      scope: MusicScope,
      id: string,
      body: AddBody,
    ): { added: number; skipped: number } | null {
      const row = owned(userId, id);
      if (!row) return null;
      if (row.kind === "smart") throw smartRefused();
      const ids = requested(scope, body);
      const existing = entryIds(id);
      const plan = planAppend(ids, new Set(existing), reachableIds(scope, ids));
      if (existing.length + plan.add.length > limits.maxTracks)
        throw new PlaylistError(409, "playlist_full", "too many tracks for one playlist");
      if (plan.add.length > 0) {
        const t = now();
        immediate(db, (tx) => {
          append(tx, id, plan.add, t);
          tx.run(sql`UPDATE playlists SET updated_at = ${t} WHERE id = ${id}`);
        });
      }
      return { added: plan.add.length, skipped: plan.skipped };
    },

    /** Returns false when the playlist is not the caller's (the route answers 404). */
    removeTrack(userId: string, id: string, trackId: string): boolean {
      const row = owned(userId, id);
      if (!row) return false;
      if (row.kind === "smart") throw smartRefused();
      immediate(db, (tx) => {
        const at = tx.get<{ position: number }>(
          sql`SELECT position FROM playlist_tracks WHERE playlist_id = ${id} AND track_id = ${trackId}`,
        );
        if (!at) return;
        tx.run(
          sql`DELETE FROM playlist_tracks WHERE playlist_id = ${id} AND track_id = ${trackId}`,
        );
        tx.run(
          sql`UPDATE playlist_tracks SET position = position - 1 WHERE playlist_id = ${id} AND position > ${at.position}`,
        );
        tx.run(sql`UPDATE playlists SET updated_at = ${now()} WHERE id = ${id}`);
      });
      return true;
    },

    reorder(
      userId: string,
      scope: MusicScope,
      id: string,
      trackIds: string[],
    ): PlaylistDetail | null {
      const row = owned(userId, id);
      if (!row) return null;
      if (row.kind === "smart") throw smartRefused();
      const t = now();
      immediate(db, (tx) => {
        const current = tx
          .all<{ track_id: string }>(
            sql`SELECT track_id FROM playlist_tracks WHERE playlist_id = ${id} ORDER BY position`,
          )
          .map((r) => r.track_id);
        if (!isExactOrder(current, trackIds))
          throw new PlaylistError(
            409,
            "order_mismatch",
            "the order must list exactly the playlist's current entries; refetch it",
          );
        trackIds.forEach((tid, i) => {
          tx.run(
            sql`UPDATE playlist_tracks SET position = ${i} WHERE playlist_id = ${id} AND track_id = ${tid}`,
          );
        });
        tx.run(sql`UPDATE playlists SET updated_at = ${t} WHERE id = ${id}`);
      });
      return detail({ ...row, updated_at: t }, userId, scope);
    },

    /** The editor's live preview: nothing is written. */
    preview(
      userId: string,
      scope: MusicScope,
      rules: SmartRules,
    ): { total: number; tracks: TrackSummary[] } {
      assertRulesInScope(rules, scope);
      const r = runSmart(userId, scope, rules, 0);
      return { total: r.total, tracks: r.tracks.slice(0, SMART_PREVIEW_TRACKS) };
    },

    /** A new manual playlist "<name> (saved)" holding the smart playlist's current result. */
    freeze(userId: string, scope: MusicScope, id: string): PlaylistDetail | null {
      const row = owned(userId, id);
      if (!row) return null;
      if (row.kind !== "smart")
        throw new PlaylistError(409, "not_smart_playlist", "only smart playlists can be saved");
      if (countOf(userId) >= limits.maxPerUser)
        throw new PlaylistError(409, "playlist_limit", "playlist limit reached");
      const stored = storedOf(row);
      const { ids } = runSmart(userId, scope, rulesOf(stored), stored.seed);
      let name = "";
      for (let n = 1; n < 1000; n++) {
        const suffix = n === 1 ? " (saved)" : ` (saved ${n})`;
        name = `${row.name.slice(0, 100 - suffix.length)}${suffix}`;
        if (!nameTaken(userId, name)) break;
      }
      const newId = randomUUID();
      const t = now();
      try {
        immediate(db, (tx) => {
          tx.run(
            sql`INSERT INTO playlists (id, user_id, name, created_at, updated_at) VALUES (${newId}, ${userId}, ${name}, ${t}, ${t})`,
          );
          append(tx, newId, ids, t);
        });
      } catch (err) {
        if (isUnique(err)) throw taken();
        throw err;
      }
      return detail(owned(userId, newId) as PlaylistRow, userId, scope);
    },

    /** New random seed for a smart playlist that sorts by `random`. */
    reshuffle(userId: string, scope: MusicScope, id: string): PlaylistDetail | null {
      const row = owned(userId, id);
      if (!row) return null;
      if (row.kind !== "smart")
        throw new PlaylistError(
          409,
          "not_smart_playlist",
          "only smart playlists can be reshuffled",
        );
      const stored = storedOf(row);
      if (stored.sort.field !== "random")
        throw new PlaylistError(409, "not_random", "this playlist does not sort randomly");
      const json = storeJson(rulesOf(stored), newSeed());
      db.run(sql`UPDATE playlists SET rules_json = ${json} WHERE id = ${id}`);
      return detail({ ...row, rules_json: json }, userId, scope);
    },

    /** Own playlists whose name contains `text` (music search; at most 200 playlists per user). */
    search(userId: string, scope: MusicScope, text: string, limit: number): PlaylistSummary[] {
      const needle = text.trim().toLowerCase();
      if (!needle) return [];
      return rowsWithCover(userId, scope)
        .filter((r) => r.name.toLowerCase().includes(needle))
        .slice(0, limit)
        .map((r) => summary(r, userId, scope));
    },

    /** Owner only: allows (or stops) other members playing this playlist from a tag. Idempotent. `false`: not the caller's playlist. */
    setTagPlay(userId: string, id: string, on: boolean): boolean {
      if (!owned(userId, id)) return false;
      db.run(
        sql`UPDATE playlists SET tag_play = ${on ? 1 : 0} WHERE id = ${id} AND user_id = ${userId}`,
      );
      return true;
    },

    /**
     * The songs of a playlist for a tag tap, from the CALLER's point of view: the owner always, anyone else only while the
     * owner has allowed it. Songs the caller cannot see (a library without their grant, hidden, missing) are left out with
     * no count. A smart playlist is evaluated with the owner's rules and the owner's own data (plays, likes) but only over
     * what the caller can see. Null for an unknown playlist, or one the caller may not use (the two look the same).
     */
    tagTracks(
      callerId: string,
      scope: MusicScope,
      id: string,
    ): { id: string; name: string; tracks: TrackSummary[] } | null {
      const row = db.get<PlaylistRow & { user_id: string }>(
        sql`SELECT ${COLS}, p.user_id FROM playlists p WHERE p.id = ${id}`,
      );
      if (!row || (row.user_id !== callerId && row.tag_play !== 1)) return null;
      if (row.kind === "smart") {
        const stored = storedOf(row);
        return {
          id: row.id,
          name: row.name,
          tracks: runSmart(row.user_id, scope, rulesOf(stored), stored.seed).tracks,
        };
      }
      return { id: row.id, name: row.name, tracks: music.tracksByIds(scope, entryIds(row.id)) };
    },

    /** Playlists the caller owns (ids), for validating play contexts. */
    ownsPlaylist(userId: string, id: string): boolean {
      return owned(userId, id) !== undefined;
    },

    /** `{manual, smart}` counts (the `sb_playlists_by_kind` gauge). */
    kindCounts(): { manual: number; smart: number } {
      const rows = db.all<{ kind: string; n: number }>(
        sql`SELECT kind, count(*) AS n FROM playlists GROUP BY kind`,
      );
      const n = (k: string) => rows.find((r) => r.kind === k)?.n ?? 0;
      return { manual: n("manual"), smart: n("smart") };
    },
  };
}

export type PlaylistService = ReturnType<typeof createPlaylistService>;
