import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { MusicScope } from "../../src/music/service.js";
import { type MediaEnv, type MediaEnvOptions, makeMediaEnv } from "./media-env.js";
import { type SeedAlbum, seedAlbum } from "./music-seed-http.js";

export const DAY = 86_400_000;
export const MIN = 60_000;

/** Phase 8 fixture: two music libraries, five members (`a`..`e`), one of them (`out`) granted only the second. */
export async function personalWorld(opts: MediaEnvOptions = {}) {
  const env = makeMediaEnv(opts);
  const admin = await env.addUser("admin", { admin: true });
  const lib = env.svc.libraries.create({ name: "Music", kind: "music", prefix: "music/" });
  const other = env.svc.libraries.create({ name: "Other", kind: "music", prefix: "tunes/" });
  const users: Record<string, { id: string; username: string; password: string; cookie: string }> =
    {};
  for (const name of ["a", "b", "c", "d", "e"]) {
    const acc = await env.addUser(`user-${name}`);
    env.svc.libraries.setGrant({ libraryId: lib.id, userId: acc.id, role: "listener" });
    users[name] = { ...acc, cookie: await env.cookieFor(acc) };
  }
  const out = await env.addUser("outsider");
  env.svc.libraries.setGrant({ libraryId: other.id, userId: out.id, role: "listener" });
  const outsider = { ...out, cookie: await env.cookieFor(out) };
  const adminCookie = await env.cookieFor(admin);
  const u = (n: string) => users[n] as NonNullable<(typeof users)[string]>;
  return { env, admin, adminCookie, lib, other, users, u, outsider };
}
export type PersonalWorld = Awaited<ReturnType<typeof personalWorld>>;

/** The scope of a member who reaches exactly `libraryIds`. */
export const scopeOf = (...libraryIds: string[]): MusicScope => ({
  libraryIds,
  canDownload: () => true,
});

/** Seed an album and return its track ids. */
export const album = (env: MediaEnv, a: SeedAlbum) => seedAlbum(env, a);

/** One finished play of `trackId` by `userId` at `at` (epoch ms), straight into `play_history`. */
export function play(
  env: MediaEnv,
  userId: string,
  trackId: string,
  at: number,
  ctx?: { type: "album" | "playlist" | "liked" | "radio"; id: string },
): void {
  env.opened.db.run(
    sql`INSERT INTO play_history (user_id, target_type, target_id, started_at, listened_ms, device_id, context_type, context_id, client_id) VALUES (${userId}, 'track', ${trackId}, ${at}, 60000, 'dev', ${ctx?.type ?? null}, ${ctx?.id ?? null}, ${randomUUID()})`,
  );
}

export function like(env: MediaEnv, userId: string, trackId: string, at: number): void {
  env.opened.db.run(
    sql`INSERT OR IGNORE INTO track_likes (user_id, track_id, liked_at) VALUES (${userId}, ${trackId}, ${at})`,
  );
}

export const count = (env: MediaEnv, table: string, where = "1 = 1"): number =>
  (
    env.opened.sqlite.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as {
      n: number;
    }
  ).n;

/**
 * Bulk-seed a large library straight through prepared statements (what a scan would have written:
 * items, albums, artists, files, tracks, track artists and genres; no search rows).
 */
export function bulkSeed(
  env: MediaEnv,
  o: {
    libraryId: string;
    tracks: number;
    perAlbum: number;
    artists: number;
    genres: string[];
    rng: () => number;
  },
): { trackIds: string[]; albumIds: string[]; artistIds: string[]; genreIds: string[] } {
  const db = env.opened.sqlite;
  const t = env.clock.t;
  const trackIds: string[] = [];
  const albumIds: string[] = [];
  const artistIds: string[] = [];
  const genreIds: string[] = [];
  const ins = {
    artist: db.prepare(
      "INSERT INTO artists (id, library_id, name, norm_name, sort_name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ),
    genre: db.prepare("INSERT INTO genres (id, library_id, name, norm_name) VALUES (?, ?, ?, ?)"),
    item: db.prepare(
      "INSERT INTO items (id, library_id, kind, source_key, title, sort_title, duration_ms, fingerprint, added_at, updated_at) VALUES (?, ?, 'album', ?, ?, ?, ?, ?, ?, ?)",
    ),
    album: db.prepare(
      "INSERT INTO albums (item_id, album_artist_id, year, type, compilation, metadata_source) VALUES (?, ?, ?, NULL, 0, 'scan')",
    ),
    file: db.prepare(
      "INSERT INTO files (id, library_id, key, etag, size, mime, duration_ms, probe_status, first_seen_at) VALUES (?, ?, ?, ?, 100, 'audio/mpeg', 200000, 'ok', ?)",
    ),
    track: db.prepare(
      "INSERT INTO tracks (id, library_id, album_item_id, file_id, disc, number, title, sort_title, duration_ms, added_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, 200000, ?)",
    ),
    ta: db.prepare("INSERT INTO track_artists (track_id, artist_id, idx) VALUES (?, ?, 0)"),
    tg: db.prepare("INSERT INTO track_genres (track_id, genre_id, idx) VALUES (?, ?, ?)"),
  };
  db.transaction(() => {
    for (let i = 0; i < o.artists; i++) {
      const id = randomUUID();
      artistIds.push(id);
      ins.artist.run(id, o.libraryId, `Artist ${i}`, `artist ${i}`, `artist ${i}`, t);
    }
    for (const g of o.genres) {
      const id = randomUUID();
      genreIds.push(id);
      ins.genre.run(id, o.libraryId, g, g.toLowerCase());
    }
    let n = 0;
    while (n < o.tracks) {
      const albumId = randomUUID();
      albumIds.push(albumId);
      const aIdx = Math.floor(o.rng() * o.artists);
      const gIdx = Math.floor(o.rng() * o.genres.length);
      const year = 1960 + Math.floor(o.rng() * 60);
      const added = t - Math.floor(o.rng() * 700) * DAY;
      const no = albumIds.length;
      ins.item.run(
        albumId,
        o.libraryId,
        `music/a${no}/`,
        `Album ${no}`,
        `album ${no}`,
        0,
        randomUUID(),
        added,
        added,
      );
      ins.album.run(albumId, artistIds[aIdx], year);
      for (let k = 0; k < o.perAlbum && n < o.tracks; k++, n++) {
        const id = randomUUID();
        const fid = randomUUID();
        trackIds.push(id);
        ins.file.run(fid, o.libraryId, `music/t${n}.mp3`, `e${n}`, t);
        ins.track.run(id, o.libraryId, albumId, fid, k + 1, `Track ${n}`, `track ${n}`, added);
        ins.ta.run(id, artistIds[aIdx]);
        ins.tg.run(id, genreIds[gIdx], 0);
        if (o.rng() < 0.3) ins.tg.run(id, genreIds[(gIdx + 1) % genreIds.length], 1);
      }
    }
  })();
  return { trackIds, albumIds, artistIds, genreIds };
}

/** `n` plays spread over the last 400 days among `userIds` and `trackIds` (skewed to a popular head). */
export function bulkPlays(
  env: MediaEnv,
  o: { userIds: string[]; trackIds: string[]; n: number; rng: () => number },
): void {
  const db = env.opened.sqlite;
  const stmt = db.prepare(
    "INSERT INTO play_history (user_id, target_type, target_id, started_at, listened_ms, device_id) VALUES (?, 'track', ?, ?, 60000, 'dev')",
  );
  db.transaction(() => {
    for (let i = 0; i < o.n; i++) {
      const user = o.userIds[Math.floor(o.rng() * o.userIds.length)];
      // the first 10 % of tracks get about half of the plays
      const span = o.rng() < 0.5 ? Math.floor(o.trackIds.length / 10) : o.trackIds.length;
      const track = o.trackIds[Math.floor(o.rng() * span)];
      stmt.run(user, track, env.clock.t - Math.floor(o.rng() * 400 * DAY));
    }
  })();
}
