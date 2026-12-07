import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPlaylistService } from "../../src/music/playlists.js";
import { createPlaysService } from "../../src/music/plays.js";
import { createMusicService, type MusicScope } from "../../src/music/service.js";
import { createProgressService } from "../../src/progress/service.js";
import { makeAuthEnv } from "../helpers/auth-env.js";
import { seedAlbum } from "../helpers/music-seed.js";

interface Snap {
  target_type: string;
  title: string | null;
  artist: string | null;
  album: string | null;
  album_artist: string | null;
  genre: string | null;
  duration_ms: number | null;
  library_id: string | null;
}

describe("play_history snapshot", () => {
  let env: ReturnType<typeof makeAuthEnv>;
  let userId: string;
  let musicLib: string;
  let bookLib: string;
  let podLib: string;
  const db = () => env.opened.db;
  const snaps = () =>
    db().all<Snap>(
      sql`SELECT target_type, title, artist, album, album_artist, genre, duration_ms, library_id FROM play_history ORDER BY id`,
    );

  beforeEach(() => {
    env = makeAuthEnv();
    userId = env.svc.users.create({ username: "alice", passwordHash: "h" }).id;
    musicLib = env.svc.libraries.create({ name: "Music", kind: "music", prefix: "music" }).id;
    bookLib = env.svc.libraries.create({ name: "Books", kind: "book", prefix: "books" }).id;
    podLib = env.svc.libraries.create({ name: "Pods", kind: "podcast", prefix: "pods" }).id;
  });
  afterEach(() => env.cleanup());

  function seedBook(): string {
    const id = randomUUID();
    const t = env.clock.t;
    db().run(
      sql`INSERT INTO items (id, library_id, kind, source_key, title, sort_title, duration_ms, fingerprint, added_at, updated_at) VALUES (${id}, ${bookLib}, 'book', ${`books/${id}/`}, 'Dune', 'dune', 3600000, 'f', ${t}, ${t})`,
    );
    db().run(
      sql`INSERT INTO people (id, name, sort_name) VALUES ('p1', 'Frank Herbert', 'Herbert')`,
    );
    db().run(sql`INSERT INTO people (id, name, sort_name) VALUES ('p2', 'Narrator', 'Narrator')`);
    db().run(
      sql`INSERT INTO item_people (item_id, person_id, role, idx) VALUES (${id}, 'p1', 'author', 0), (${id}, 'p2', 'narrator', 0)`,
    );
    db().run(sql`INSERT INTO series (id, name) VALUES ('s1', 'Dune Chronicles')`);
    db().run(sql`INSERT INTO item_series (item_id, series_id) VALUES (${id}, 's1')`);
    return id;
  }

  function seedEpisode(): string {
    const pod = randomUUID();
    const ep = randomUUID();
    const t = env.clock.t;
    db().run(
      sql`INSERT INTO items (id, library_id, kind, source_key, title, sort_title, duration_ms, fingerprint, added_at, updated_at) VALUES (${pod}, ${podLib}, 'podcast', ${`pods/${pod}/`}, 'The Show', 'the show', 0, 'f', ${t}, ${t})`,
    );
    db().run(
      sql`INSERT INTO podcasts (item_id, feed_url, feed_url_hash, author, created_at) VALUES (${pod}, 'https://x.test/feed', 'h', 'Show Host', ${t})`,
    );
    db().run(
      sql`INSERT INTO episodes (id, podcast_item_id, guid, title, pub_date, enclosure_url, media_kind, duration_ms, first_seen_at, updated_at) VALUES (${ep}, ${pod}, 'g1', 'Episode One', ${t}, 'https://x.test/a.mp3', 'audio', 90000, ${t}, ${t})`,
    );
    return ep;
  }

  function seedTaggedAlbum() {
    const a = seedAlbum(env, {
      libraryId: musicLib,
      title: "Greatest",
      tracks: [{ title: "Song" }],
    });
    const trackId = a.trackIds[0] as string;
    db().run(
      sql`INSERT INTO artists (id, library_id, name, norm_name, sort_name, created_at) VALUES ('a2', ${musicLib}, 'Guest', 'guest', 'guest', 1)`,
    );
    db().run(
      sql`INSERT INTO track_artists (track_id, artist_id, idx) VALUES (${trackId}, 'a2', 1)`,
    );
    db().run(
      sql`INSERT INTO genres (id, library_id, name, norm_name) VALUES ('g1', ${musicLib}, 'Rock', 'rock'), ('g2', ${musicLib}, 'Pop', 'pop')`,
    );
    db().run(
      sql`INSERT INTO track_genres (track_id, genre_id, idx) VALUES (${trackId}, 'g1', 0), (${trackId}, 'g2', 1)`,
    );
    return { ...a, trackId };
  }

  it("a track play carries the snapshot", () => {
    const a = seedTaggedAlbum();
    const music = createMusicService({ db: db() });
    const playlists = createPlaylistService({
      db: db(),
      music,
      now: () => env.clock.t,
      limits: { maxPerUser: 10, maxTracks: 100 },
    });
    const plays = createPlaysService({
      db: db(),
      music,
      playlists,
      now: () => env.clock.t,
      minSeconds: 30,
    });
    const scope: MusicScope = { libraryIds: [musicLib], canDownload: () => true };
    plays.record(userId, scope, {
      clientId: "c1",
      trackId: a.trackId,
      contextType: null,
      contextId: null,
      startedAt: env.clock.t - 1000,
      listenedMs: 60_000,
      deviceId: "dev",
    } as Parameters<typeof plays.record>[2]);
    const [row] = snaps();
    expect(row).toMatchObject({
      target_type: "track",
      title: "Song",
      album: "Greatest",
      genre: "Rock",
      duration_ms: 180_000,
      library_id: musicLib,
    });
    expect(row?.artist).toMatch(/^Artist .*, Guest$/);
    expect(row?.album_artist).toMatch(/^Artist /);
  });

  it("a book and an episode progress save carry the snapshot", () => {
    const bookId = seedBook();
    const epId = seedEpisode();
    const progress = createProgressService({ db: db(), now: () => env.clock.t });
    const input = {
      positionMs: 1000,
      durationMs: 3_600_000,
      isFinished: false,
      clientUpdatedAt: env.clock.t,
      listenedMs: 5000,
    };
    progress.writeProgress(userId, bookId, input);
    progress.writeProgress(userId, epId, input, { targetType: "episode" });
    const [book, ep] = snaps();
    expect(book).toEqual({
      target_type: "book",
      title: "Dune",
      artist: "Frank Herbert",
      album: "Dune Chronicles",
      album_artist: null,
      genre: null,
      duration_ms: 3_600_000,
      library_id: bookLib,
    });
    expect(ep).toEqual({
      target_type: "episode",
      title: "Episode One",
      artist: "Show Host",
      album: "The Show",
      album_artist: null,
      genre: null,
      duration_ms: 90_000,
      library_id: podLib,
    });
  });

  it("deleting a library keeps the member's plays", () => {
    const bookId = seedBook();
    const progress = createProgressService({ db: db(), now: () => env.clock.t });
    progress.writeProgress(userId, bookId, {
      positionMs: 1,
      durationMs: 10,
      isFinished: false,
      clientUpdatedAt: env.clock.t,
      listenedMs: 5000,
    });
    env.svc.libraries.delete(bookLib);
    expect(snaps()).toMatchObject([
      { title: "Dune", artist: "Frank Herbert", library_id: bookLib },
    ]);
  });

  it("the migration backfills rows written before the snapshot existed", () => {
    const a = seedTaggedAlbum();
    const bookId = seedBook();
    const epId = seedEpisode();
    const gone = randomUUID();
    for (const [type, id] of [
      ["track", a.trackId],
      ["book", bookId],
      ["episode", epId],
      ["book", gone],
    ] as const) {
      db().run(
        sql`INSERT INTO play_history (user_id, target_type, target_id, started_at, listened_ms) VALUES (${userId}, ${type}, ${id}, 1, 1000)`,
      );
    }
    const file = readFileSync(
      join(import.meta.dirname, "../../drizzle/0026_play_history_snapshot.sql"),
      "utf8",
    );
    const updates = file
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter((s) => s.startsWith("UPDATE"));
    expect(updates).toHaveLength(3);
    for (const u of updates) env.opened.sqlite.exec(u);
    const [track, book, ep, missing] = snaps();
    expect(track).toMatchObject({
      title: "Song",
      album: "Greatest",
      genre: "Rock",
      library_id: musicLib,
    });
    expect(book).toMatchObject({
      title: "Dune",
      artist: "Frank Herbert",
      album: "Dune Chronicles",
    });
    expect(ep).toMatchObject({ title: "Episode One", artist: "Show Host", duration_ms: 90_000 });
    expect(missing).toMatchObject({ title: null, library_id: null });
  });
});
