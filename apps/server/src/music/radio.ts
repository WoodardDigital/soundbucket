import type { RadioRequest, RadioResponse } from "@soundbucket/api";
import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  chunks,
  hashSeed,
  idList,
  MusicError,
  mulberry32,
  type Random,
  scrambleKey,
  shuffled,
} from "./rng.js";
import type { MusicScope, MusicService } from "./service.js";
import { TRACK_VISIBLE } from "./visibility.js";

const DAY_MS = 86_400_000;

/** Scoring weights (HARD to tune blind: they live in one place on purpose). */
export const RADIO_WEIGHTS = {
  sameArtist: 3,
  genreJaccard: 4,
  yearNear: 1,
  yearWindow: 5,
  coPlayOwnPerSession: 2,
  coPlayOwnCap: 6,
  coPlayServerPerMember: 1,
  coPlayServerCap: 4,
  liked: 1.5,
  playedRecently: -3,
  playedRecentlyMs: DAY_MS,
  jitter: 1,
} as const;

export const RADIO = {
  /** Candidate pool before scoring. */
  maxCandidates: 2000,
  /** Plays closer than this belong to one session. */
  sessionGapMs: 30 * 60_000,
  /** Server-wide co-play counts only when this many different members played both tracks. */
  minMembers: 3,
  coPlayDays: 365,
  /** At most this many seeds drive the co-play lookups (the rest only shape the profile). */
  maxCoPlaySeeds: 10,
  artistWindow: 10,
  maxPerArtistInWindow: 2,
} as const;

export interface TrackMeta {
  id: string;
  albumId: string;
  /** Normalised names of the track's artists and the album artist. */
  artists: string[];
  /** The first track artist (diversity key). */
  primary: string;
  genres: string[];
  year: number | null;
}

export interface Profile {
  artists: Set<string>;
  genres: Set<string>;
  medianYear: number | null;
}

export interface Signals {
  /** Member's own sessions that contained both the seed and the candidate. */
  ownSessions: Map<string, number>;
  /** Distinct members (>= 3, enforced in SQL) who played both within one session. */
  serverMembers: Map<string, number>;
  liked: Set<string>;
  /** Played by the member in the last 24 h. */
  recent: Set<string>;
}

/** Pure: the seed's artists, genres and median album year. */
export function profileOf(seeds: TrackMeta[]): Profile {
  const years = seeds
    .map((s) => s.year)
    .filter((y): y is number => y !== null)
    .sort((a, b) => a - b);
  return {
    artists: new Set(seeds.flatMap((s) => s.artists)),
    genres: new Set(seeds.flatMap((s) => s.genres)),
    medianYear: years.length === 0 ? null : (years[Math.floor((years.length - 1) / 2)] ?? null),
  };
}

/** Pure: Jaccard similarity of two sets (0 when both are empty). */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let both = 0;
  for (const x of a) if (b.has(x)) both++;
  return both / (a.size + b.size - both);
}

/** Pure: a candidate's score. `jitter` is a value in [0, 1) from the injected RNG. */
export function scoreOf(c: TrackMeta, p: Profile, s: Signals, jitter: number): number {
  const w = RADIO_WEIGHTS;
  let score = 0;
  if (c.artists.some((a) => p.artists.has(a))) score += w.sameArtist;
  score += w.genreJaccard * jaccard(new Set(c.genres), p.genres);
  if (c.year !== null && p.medianYear !== null && Math.abs(c.year - p.medianYear) <= w.yearWindow)
    score += w.yearNear;
  score += Math.min(w.coPlayOwnCap, (s.ownSessions.get(c.id) ?? 0) * w.coPlayOwnPerSession);
  score += Math.min(w.coPlayServerCap, (s.serverMembers.get(c.id) ?? 0) * w.coPlayServerPerMember);
  if (s.liked.has(c.id)) score += w.liked;
  if (s.recent.has(c.id)) score += w.playedRecently;
  return score + jitter * w.jitter;
}

export interface Scored {
  meta: TrackMeta;
  score: number;
}

/**
 * Pure greedy pick by score with diversity: at most 2 tracks per artist in any 10, never two from
 * the same album in a row. `history` is what was picked before (the constraints span it).
 */
export function pickDiverse(pool: Scored[], limit: number, history: TrackMeta[] = []): Scored[] {
  const rest = [...pool].sort((a, b) => b.score - a.score || (a.meta.id < b.meta.id ? -1 : 1));
  const trail = [...history];
  const out: Scored[] = [];
  while (out.length < limit && rest.length > 0) {
    const last = trail[trail.length - 1];
    const window = trail.slice(-(RADIO.artistWindow - 1));
    const at = rest.findIndex(
      (c) =>
        c.meta.albumId !== last?.albumId &&
        window.filter((w) => w.primary === c.meta.primary).length < RADIO.maxPerArtistInWindow,
    );
    if (at < 0) break;
    const [chosen] = rest.splice(at, 1);
    if (!chosen) break;
    out.push(chosen);
    trail.push(chosen.meta);
  }
  return out;
}

/** The session token: opaque to clients; keeps the mix consistent across batches. */
export function encodeSession(s: { seed: number; batch: number }): string {
  return Buffer.from(JSON.stringify([s.seed, s.batch])).toString("base64url");
}
export function decodeSession(token: string | undefined): { seed: number; batch: number } | null {
  if (!token) return null;
  try {
    const v: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    if (
      Array.isArray(v) &&
      v.length === 2 &&
      Number.isInteger(v[0]) &&
      Number.isInteger(v[1]) &&
      v[0] >= 0 &&
      v[1] >= 0 &&
      v[1] < 1_000_000
    )
      return { seed: v[0], batch: v[1] };
  } catch {
    // an unknown token just starts a new session
  }
  return null;
}

// --- SQL (exported so the plan test can run EXPLAIN QUERY PLAN on exactly what runs) -------------

/** The member's own sessions (plays with gaps under 30 min) that contain a seed: tracks by session count. */
export function ownCoPlaySql(userId: string, seeds: string[], since: number): SQL {
  return sql`WITH p AS (
      SELECT id, target_id, started_at,
        CASE WHEN started_at - lag(started_at) OVER (ORDER BY started_at, id) > ${RADIO.sessionGapMs} THEN 1 ELSE 0 END AS brk
      FROM play_history WHERE user_id = ${userId} AND target_type = 'track' AND started_at > ${since}
    ), s AS MATERIALIZED (
      SELECT target_id, sum(brk) OVER (ORDER BY started_at, id) AS sess FROM p
    )
    SELECT s.target_id AS id, count(DISTINCT s.sess) AS n FROM s
    WHERE s.sess IN (SELECT sess FROM s WHERE target_id IN (${idList(seeds)})) AND s.target_id NOT IN (${idList(seeds)})
    GROUP BY s.target_id ORDER BY n DESC, id LIMIT 400`;
}

/**
 * Server-wide co-play: a (seed, track) pair counts only when at least 3 different members played
 * both within 30 minutes of each other. The threshold is the HAVING clause: the database never
 * returns a pair below it, so a single member's habits cannot be read from another's radio.
 */
export function serverCoPlaySql(seeds: string[], since: number): SQL {
  return sql`SELECT id, max(m) AS m FROM (
      SELECT p2.target_id AS id, p1.target_id AS sid, count(DISTINCT p1.user_id) AS m
      FROM play_history p1
      JOIN play_history p2 ON p2.user_id = p1.user_id AND p2.target_type = 'track' AND p2.target_id <> p1.target_id
        AND p2.started_at BETWEEN p1.started_at - ${RADIO.sessionGapMs} AND p1.started_at + ${RADIO.sessionGapMs}
      WHERE p1.target_type = 'track' AND p1.target_id IN (${idList(seeds)}) AND p1.started_at > ${since}
        AND p2.target_id NOT IN (${idList(seeds)})
      GROUP BY p2.target_id, p1.target_id
      HAVING count(DISTINCT p1.user_id) >= ${RADIO.minMembers}
    ) GROUP BY id ORDER BY m DESC, id LIMIT 400`;
}

export function recentPlaysSql(userId: string, since: number): SQL {
  return sql`SELECT DISTINCT target_id AS id FROM play_history WHERE user_id = ${userId} AND target_type = 'track' AND started_at > ${since}`;
}

export interface RadioHooks {
  onRequest?: (seed: string) => void;
  onDone?: (info: { seconds: number; candidates: number }) => void;
}

export function createRadioService(
  deps: {
    db: Db;
    music: MusicService;
    now: () => number;
    rng: Random;
    /** Monotonic milliseconds (default `performance.now`). */
    timer?: () => number;
  } & RadioHooks,
) {
  const { db, music, now } = deps;
  const timer = deps.timer ?? (() => performance.now());

  const scoped = (scope: MusicScope) =>
    sql`t.library_id IN (${idList(scope.libraryIds)}) AND ${TRACK_VISIBLE}`;
  /**
   * For `t.id IN (...)` lookups: the unary `+` keeps the planner (no ANALYZE statistics) from
   * scanning the whole library through a library index once the list has ~50 ids (200k tracks:
   * 39 ms against 0.2 ms for 60 ids). Callers must also `ORDER BY t.rowid`: an id lookup returns rows
   * in (random) id order, and scoring draws its jitter per row in this order.
   */
  const scopedById = (scope: MusicScope) =>
    sql`+t.library_id IN (${idList(scope.libraryIds)}) AND ${TRACK_VISIBLE}`;
  const TF = sql`FROM tracks t JOIN files tf ON tf.id = t.file_id`;

  /** Metadata of the reachable tracks among `ids` (the first query enforces scope and visibility). */
  function loadMeta(scope: MusicScope, ids: string[]): Map<string, TrackMeta> {
    const out = new Map<string, TrackMeta>();
    for (const part of chunks(ids)) {
      const list = idList(part);
      const base = db.all<{ id: string; album_id: string; year: number | null; aa: string }>(
        sql`SELECT t.id, t.album_item_id AS album_id, al.year, ar.norm_name AS aa ${TF}
          JOIN albums al ON al.item_id = t.album_item_id JOIN artists ar ON ar.id = al.album_artist_id
          WHERE t.id IN (${list}) AND ${scopedById(scope)} ORDER BY t.rowid`,
      );
      const artists = new Map<string, string[]>();
      for (const r of db.all<{ track_id: string; n: string }>(
        sql`SELECT ta.track_id, a.norm_name AS n FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id IN (${list}) ORDER BY ta.idx`,
      )) {
        const l = artists.get(r.track_id);
        if (l) l.push(r.n);
        else artists.set(r.track_id, [r.n]);
      }
      const genres = new Map<string, string[]>();
      for (const r of db.all<{ track_id: string; n: string }>(
        sql`SELECT tg.track_id, g.norm_name AS n FROM track_genres tg JOIN genres g ON g.id = tg.genre_id WHERE tg.track_id IN (${list})`,
      )) {
        const l = genres.get(r.track_id);
        if (l) l.push(r.n);
        else genres.set(r.track_id, [r.n]);
      }
      for (const b of base) {
        const own = artists.get(b.id) ?? [];
        out.set(b.id, {
          id: b.id,
          albumId: b.album_id,
          artists: [...new Set([...own, b.aa])],
          primary: own[0] ?? b.aa,
          genres: genres.get(b.id) ?? [],
          year: b.year,
        });
      }
    }
    return out;
  }

  /** Resolve the seed to reachable track ids and a title; 404 when nothing is reachable. */
  function resolveSeed(
    userId: string,
    scope: MusicScope,
    seed: RadioRequest["seed"],
  ): { ids: string[]; title: string } {
    const notFound = () => new MusicError(404, "not_found", "seed not found");
    const first = (ids: string[]) => music.tracksByIds(scope, ids.slice(0, 1))[0];
    switch (seed.type) {
      case "track": {
        if (!seed.id) throw new MusicError(400, "invalid_request", "seed.id is required");
        const t = first([seed.id]);
        if (!t) throw notFound();
        return { ids: [t.id], title: t.title };
      }
      case "tracks": {
        const wanted = seed.ids ?? (seed.id ? [seed.id] : []);
        const tracks = music.tracksByIds(scope, wanted);
        if (tracks.length === 0) throw notFound();
        return { ids: tracks.map((t) => t.id), title: tracks[0]?.title ?? "" };
      }
      case "album": {
        if (!seed.id) throw new MusicError(400, "invalid_request", "seed.id is required");
        const ids = music.albumTrackIds(scope, seed.id);
        if (!ids) throw notFound();
        return { ids, title: music.albumsByIds(scope, [seed.id])[0]?.title ?? "" };
      }
      case "genre": {
        if (!seed.id) throw new MusicError(400, "invalid_request", "seed.id is required");
        // Light lookups only (a genre can hold thousands of tracks): the name and a sample of its tracks.
        const g =
          scope.libraryIds.length === 0
            ? undefined
            : db.get<{ name: string }>(
                sql`SELECT name FROM genres WHERE id = ${seed.id} AND library_id IN (${idList(scope.libraryIds)})`,
              );
        if (!g) throw notFound();
        const ids = db
          .all<{ id: string }>(
            sql`SELECT t.id ${TF} WHERE t.id IN (SELECT tg.track_id FROM track_genres tg WHERE tg.genre_id = ${seed.id})
              AND ${scoped(scope)} ORDER BY (t.rowid * ${scrambleKey(mulberry32(hashSeed(seed.id)))}) % 2147483647, t.id LIMIT 200`,
          )
          .map((r) => r.id);
        if (ids.length === 0) throw notFound();
        return { ids, title: g.name };
      }
      case "artist": {
        if (!seed.id) throw new MusicError(400, "invalid_request", "seed.id is required");
        const artist = db.get<{ name: string }>(
          sql`SELECT name FROM artists WHERE id = ${seed.id} AND library_id IN (${idList(scope.libraryIds)})`,
        );
        if (!artist || scope.libraryIds.length === 0) throw notFound();
        const ids = db
          .all<{ id: string }>(
            sql`SELECT t.id, (SELECT count(*) FROM play_history ph WHERE ph.user_id = ${userId} AND ph.target_type = 'track' AND ph.target_id = t.id) AS plays
              ${TF} WHERE (t.id IN (SELECT ta.track_id FROM track_artists ta WHERE ta.artist_id = ${seed.id})
                OR t.album_item_id IN (SELECT al.item_id FROM albums al WHERE al.album_artist_id = ${seed.id}))
                AND ${scoped(scope)} ORDER BY plays DESC, t.id LIMIT 30`,
          )
          .map((r) => r.id);
        if (ids.length === 0) throw notFound();
        return { ids, title: artist.name };
      }
      case "liked": {
        const ids =
          scope.libraryIds.length === 0
            ? []
            : db
                .all<{ id: string }>(
                  sql`SELECT t.id ${TF} JOIN track_likes tl ON tl.track_id = t.id WHERE tl.user_id = ${userId} AND ${scoped(scope)} ORDER BY tl.liked_at DESC, t.id LIMIT 200`,
                )
                .map((r) => r.id);
        return { ids, title: "Liked Songs" };
      }
      default:
        throw new MusicError(400, "invalid_request", "unknown seed type");
    }
  }

  /** Library tracks in a stable pseudo-random order for `key` (seeded; never the SQL `random()`). */
  function sample(scope: MusicScope, key: number, limit: number, extra?: SQL): string[] {
    if (scope.libraryIds.length === 0) return [];
    return db
      .all<{ id: string }>(
        sql`SELECT t.id ${TF} WHERE ${scoped(scope)}${extra ? sql` AND ${extra}` : sql``} ORDER BY (t.rowid * ${key}) % 2147483647, t.id LIMIT ${limit}`,
      )
      .map((r) => r.id);
  }

  return {
    next(userId: string, scope: MusicScope, req: RadioRequest): RadioResponse {
      const started = timer();
      deps.onRequest?.(req.seed.type);
      const limit = Math.max(1, Math.min(50, req.limit ?? 25));
      const t0 = now();
      const resolved = resolveSeed(userId, scope, req.seed);
      const prior = decodeSession(req.session);
      const session = prior
        ? { seed: prior.seed, batch: prior.batch + 1 }
        : { seed: Math.floor(deps.rng() * 2_147_483_647), batch: 0 };
      const rng = mulberry32(session.seed * 7919 + session.batch);

      const seedSet = new Set(resolved.ids);
      // A track or album radio never replays its seed; artist, genre and liked radio play from that very pool.
      const banSeeds =
        req.seed.type === "track" || req.seed.type === "tracks" || req.seed.type === "album";
      const seedMeta = [...loadMeta(scope, resolved.ids).values()];
      const profile = profileOf(seedMeta);
      // A genre radio is about the genre, not about the artists of the tracks sampled from it.
      if (req.seed.type === "genre") profile.artists.clear();
      const coSeeds = shuffled([...seedSet].sort(), rng).slice(0, RADIO.maxCoPlaySeeds);

      const own = new Map<string, number>();
      const server = new Map<string, number>();
      if (coSeeds.length > 0) {
        const since = t0 - RADIO.coPlayDays * DAY_MS;
        for (const r of db.all<{ id: string; n: number }>(ownCoPlaySql(userId, coSeeds, since)))
          own.set(r.id, r.n);
        for (const r of db.all<{ id: string; m: number }>(serverCoPlaySql(coSeeds, since)))
          server.set(r.id, r.m);
      }
      const liked = new Set(
        db
          .all<{ id: string }>(
            sql`SELECT track_id AS id FROM track_likes WHERE user_id = ${userId}`,
          )
          .map((r) => r.id),
      );
      const recent = new Set(
        db
          .all<{ id: string }>(recentPlaysSql(userId, t0 - RADIO_WEIGHTS.playedRecentlyMs))
          .map((r) => r.id),
      );
      const signals: Signals = { ownSessions: own, serverMembers: server, liked, recent };

      const run = (exclude: Set<string>): { tracks: string[]; candidates: number } => {
        const banned = (id: string) => (banSeeds && seedSet.has(id)) || exclude.has(id);
        const pool = new Set<string>();
        const add = (ids: Iterable<string>, cap: number) => {
          let n = 0;
          for (const id of ids) {
            if (n >= cap) break;
            if (banned(id) || pool.has(id)) continue;
            pool.add(id);
            n++;
          }
        };
        add([...own.keys(), ...server.keys()], 400);
        if (scope.libraryIds.length > 0) {
          const key = scrambleKey(rng);
          if (profile.artists.size > 0) {
            const artistIds = db
              .all<{ id: string }>(
                sql`SELECT id FROM artists WHERE library_id IN (${idList(scope.libraryIds)}) AND norm_name IN (${idList([...profile.artists].slice(0, 50))})`,
              )
              .map((r) => r.id);
            if (artistIds.length > 0) {
              const ids = idList(artistIds);
              add(
                db
                  .all<{ id: string }>(
                    sql`SELECT t.id ${TF} WHERE (t.id IN (SELECT ta.track_id FROM track_artists ta WHERE ta.artist_id IN (${ids}))
                      OR t.album_item_id IN (SELECT al.item_id FROM albums al WHERE al.album_artist_id IN (${ids})))
                      AND ${scoped(scope)} ORDER BY (t.rowid * ${key}) % 2147483647, t.id LIMIT 1000`,
                  )
                  .map((r) => r.id),
                1000,
              );
            }
          }
          if (profile.genres.size > 0) {
            const genreIds = db
              .all<{ id: string }>(
                sql`SELECT id FROM genres WHERE library_id IN (${idList(scope.libraryIds)}) AND norm_name IN (${idList([...profile.genres].slice(0, 20))})`,
              )
              .map((r) => r.id);
            if (genreIds.length > 0)
              add(
                db
                  .all<{ id: string }>(
                    sql`SELECT t.id ${TF} WHERE t.id IN (SELECT tg.track_id FROM track_genres tg WHERE tg.genre_id IN (${idList(genreIds)}))
                      AND ${scoped(scope)} ORDER BY (t.rowid * ${key}) % 2147483647, t.id LIMIT 800`,
                  )
                  .map((r) => r.id),
                800,
              );
          }
          add(shuffled([...liked].sort(), rng), 100);
        }
        const ids = [...pool].slice(0, RADIO.maxCandidates);
        const metas = loadMeta(scope, ids);
        const scored: Scored[] = [...metas.values()].map((m) => ({
          meta: m,
          score: scoreOf(m, profile, signals, rng()),
        }));
        const picks = pickDiverse(scored, limit);
        const chosen = new Set(picks.map((p) => p.meta.id));
        const history = picks.map((p) => p.meta);

        // Not enough: fill from the seed's genres, then the whole scoped library.
        let spare: Scored[] = [];
        if (picks.length < limit) {
          const need = limit - picks.length;
          const fillKey = scrambleKey(rng);
          const fillIds = new Set<string>();
          if (profile.genres.size > 0 && scope.libraryIds.length > 0) {
            const genreIds = db
              .all<{ id: string }>(
                sql`SELECT id FROM genres WHERE library_id IN (${idList(scope.libraryIds)}) AND norm_name IN (${idList([...profile.genres].slice(0, 20))})`,
              )
              .map((r) => r.id);
            if (genreIds.length > 0)
              for (const id of sample(
                scope,
                fillKey,
                300,
                sql`t.id IN (SELECT tg.track_id FROM track_genres tg WHERE tg.genre_id IN (${idList(genreIds)}))`,
              ))
                if (!banned(id) && !chosen.has(id)) fillIds.add(id);
          }
          for (const id of sample(scope, fillKey, 300 + need))
            if (!banned(id) && !chosen.has(id)) fillIds.add(id);
          const fillMeta = loadMeta(scope, [...fillIds]);
          // Scored candidates the diversity rules held back compete with their real score first.
          const leftover = scored.filter((c) => !chosen.has(c.meta.id));
          const have = new Set(leftover.map((c) => c.meta.id));
          spare = [
            ...leftover,
            ...[...fillMeta.values()]
              .filter((m) => !have.has(m.id))
              .map((m) => ({ meta: m, score: rng() })),
          ];
          const more = pickDiverse(spare, need, history);
          for (const m of more) {
            picks.push(m);
            chosen.add(m.meta.id);
            history.push(m.meta);
          }
          // Last resort: ignore the diversity rules so radio always plays something.
          if (picks.length < limit) {
            const rest = [...scored, ...spare]
              .filter((c) => !chosen.has(c.meta.id))
              .sort((a, b) => b.score - a.score || (a.meta.id < b.meta.id ? -1 : 1));
            for (const c of rest) {
              if (picks.length >= limit) break;
              if (chosen.has(c.meta.id)) continue;
              picks.push(c);
              chosen.add(c.meta.id);
            }
          }
        }
        return { tracks: picks.map((p) => p.meta.id), candidates: ids.length };
      };

      const exclude = new Set(req.exclude ?? []);
      let result = run(exclude);
      // Everything reachable was already played this session: start over rather than go silent.
      if (result.tracks.length === 0 && exclude.size > 0) result = run(new Set());
      const tracks = music.tracksByIds(scope, result.tracks);
      deps.onDone?.({ seconds: (timer() - started) / 1000, candidates: result.candidates });
      return { tracks, session: encodeSession(session), seedTitle: resolved.title };
    },
  };
}

export type RadioService = ReturnType<typeof createRadioService>;
