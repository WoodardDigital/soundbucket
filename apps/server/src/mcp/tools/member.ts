import {
  McpAddToPlaylistInput,
  McpAlbum,
  McpBooksInProgressInput,
  McpBrowseMusicInput,
  McpCancelRequestInput,
  McpCreatePlaylistInput,
  McpCreateSmartPlaylistInput,
  McpDeletePlaylistInput,
  McpFollowPodcastInput,
  McpFreezeSmartPlaylistInput,
  McpGetAlbumInput,
  McpGetArtistInput,
  McpGetEpisodeInput,
  McpGetGenreInput,
  McpGetPlaylistInput,
  McpGetPodcastInput,
  McpGetSermonInput,
  McpLikeTracksInput,
  McpListeningStatsInput,
  McpListLikedInput,
  McpListMyRequestsInput,
  McpListPlaylistsInput,
  McpListPodcastsInput,
  McpListSermonsInput,
  McpMarkFinishedInput,
  McpNextCursor,
  McpPlaylistRef,
  McpPreviewSmartPlaylistInput,
  McpRecentlyPlayedInput,
  McpRefreshPodcastInput,
  McpRemoveFromPlaylistInput,
  McpRenamePlaylistInput,
  McpReorderPlaylistInput,
  McpRequestAlbumInput,
  McpSaveSuggestionsInput,
  McpSearchAlbumToRequestInput,
  McpSearchInput,
  McpSetPlaylistCoverInput,
  McpSuggestTracksInput,
  McpTrack,
  McpUnfollowPodcastInput,
  McpUnlikeTracksInput,
  McpUpdateSmartPlaylistInput,
  McpWhoamiInput,
  type RadioRequest,
  type SermonSummary,
} from "@soundbucket/api";
import { z } from "zod";
import { ftsQuery } from "../../items/search.js";
import type { RequestsView } from "../../lidarr/service.js";
import { createStatsService, type StatsService } from "../../music/stats.js";
import { normName } from "../../scan/music-names.js";
import {
  defineTool,
  nextOffsetCursor,
  notFound,
  offsetOf,
  refuse,
  result,
  type ToolCtx,
  type ToolDef,
  trimAlbum,
  trimPlaylist,
  trimTracks,
  UNTRUSTED,
  withinBudget,
} from "./common.js";

const Loose = z.looseObject;
const hasMedia = (env: { media: unknown }) => env.media !== undefined;
const hasPodcasts = (env: { media?: { podcasts?: unknown } | undefined }) =>
  env.media?.podcasts !== undefined;
const canRequest = (
  env: { lidarr: { enabled: boolean; canRequest(u: never): boolean } | null },
  user: unknown,
) => env.lidarr?.enabled === true && env.lidarr.canRequest(user as never);

const stats = new WeakMap<object, StatsService>();
function statsOf(ctx: ToolCtx): StatsService {
  const m = ctx.media();
  let s = stats.get(m);
  if (!s) {
    s = createStatsService({ db: m.db, music: m.music, now: m.now });
    stats.set(m, s);
  }
  return s;
}

const requireText = (q: string) => {
  if (ftsQuery(q) === null)
    throw refuse("invalid_request", "the text has no searchable characters");
};

/** Album ids expand to their tracks in order; unknown or unreachable albums are a not-found. */
function expandAlbums(
  ctx: ToolCtx,
  trackIds: string[] | undefined,
  albumIds: string[] | undefined,
) {
  const m = ctx.media();
  const scope = ctx.musicScope();
  const out = [...(trackIds ?? [])];
  for (const albumId of albumIds ?? []) {
    const ids = m.music.albumTrackIds(scope, albumId);
    if (!ids) throw notFound(`album ${albumId}`);
    out.push(...ids);
  }
  return out;
}

/** The radio engine, up to `limit` tracks (the engine hands out 50 at a time). */
function suggest(
  ctx: ToolCtx,
  a: { seed: RadioRequest["seed"]; limit: number; excludeTrackIds?: string[] },
) {
  const { svc } = ctx.env.h;
  const hit = svc.rateLimiters.radio.hit(ctx.user.id);
  if (!hit.allowed) {
    throw refuse("rate_limited", `too many suggestion requests; retry in ${hit.retryAfterSec}s`);
  }
  const m = ctx.media();
  const scope = ctx.musicScope();
  const exclude = [...(a.excludeTrackIds ?? [])];
  const tracks: ReturnType<typeof m.radio.next>["tracks"] = [];
  let session: string | undefined;
  let seedTitle = "";
  for (let i = 0; i < 2 && tracks.length < a.limit; i++) {
    const r = m.radio.next(ctx.user.id, scope, {
      seed: a.seed,
      exclude,
      limit: Math.min(50, a.limit - tracks.length),
      session,
    });
    session = r.session;
    seedTitle = r.seedTitle;
    if (r.tracks.length === 0) break;
    tracks.push(...r.tracks);
    exclude.push(...r.tracks.map((t) => t.id));
  }
  return { tracks: tracks.slice(0, a.limit), seedTitle };
}

const requestView = (v: RequestsView) => ({
  id: v.id,
  mbid: v.mbid,
  title: v.title,
  artist: v.artist,
  year: v.year,
  type: v.type,
  status: v.status,
  ...(v.progress !== undefined ? { progress: v.progress } : {}),
  itemId: v.itemId,
  reason: v.reason,
  mine: v.mine,
  createdAt: v.createdAt,
  updatedAt: v.updatedAt,
  ...("error" in v ? { error: v.error, requester: v.requester } : {}),
});

const Page = { nextCursor: McpNextCursor };

// ---------------------------------------------------------------------------------------------------
// library:read
// ---------------------------------------------------------------------------------------------------

const whoami = defineTool({
  name: "whoami",
  title: "Who am I",
  description: `The connected member: display name, whether they are an administrator, the libraries they can reach (id, name, kind) and the scopes this connection holds.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpWhoamiInput,
  output: Loose({
    user: Loose({ id: z.string(), isAdmin: z.boolean() }),
    scopes: z.array(z.string()),
  }),
  run(_a, ctx) {
    const libs = ctx.env.h.svc.libraries.listAccessible(ctx.user.id).map((a) => ({
      id: a.library.id,
      name: a.library.name,
      kind: a.library.kind,
      role: a.role,
      canDownload: a.canDownload,
    }));
    return result(`Connected; ${libs.length} libraries reachable.`, {
      user: {
        id: ctx.user.id,
        username: ctx.user.username,
        displayName: ctx.user.displayName,
        isAdmin: ctx.user.isAdmin,
      },
      libraries: libs,
      scopes: ctx.auth.scopes,
      client: ctx.auth.clientName,
      serverUrl: ctx.env.publicUrl,
    });
  },
});

const search = defineTool({
  name: "search",
  title: "Search the library",
  description: `Search music (tracks, albums, artists, genres), audiobooks, sermons, podcasts and playlists with one text query. Use kinds to narrow; with exactly one kind the result pages with a cursor. Ids from here feed the other tools.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpSearchInput,
  output: Loose({ query: z.string(), nextCursor: McpNextCursor }),
  available: hasMedia,
  run(a, ctx) {
    requireText(a.query);
    const m = ctx.media();
    const kinds = a.kinds ?? [
      "tracks",
      "albums",
      "artists",
      "genres",
      "books",
      "sermons",
      "podcasts",
      "playlists",
    ];
    const single = kinds.length === 1;
    if (a.cursor !== undefined && !single) {
      throw refuse("invalid_cursor", "a cursor only works when exactly one kind is searched");
    }
    const offset = single ? offsetOf(a.cursor) : 0;
    const budget = Math.floor(20_000 / kinds.length);
    const scope = ctx.musicScope();
    const out: Record<string, unknown> = { query: a.query };
    let total: number | null = null;
    let returned = 0;
    let more = false;
    const put = <T>(key: string, items: T[], t: number | null = null) => {
      const f = withinBudget(items, budget);
      out[key] = f.items;
      if (single) {
        total = t;
        returned = f.items.length;
        more = f.dropped > 0 || (t === null && items.length >= a.limit);
      }
    };
    const page = { q: a.query, limit: a.limit, offset };
    for (const k of kinds) {
      if (k === "tracks") {
        const r = m.music.listTracks(scope, page);
        put("tracks", trimTracks(ctx, r.tracks), r.total);
      } else if (k === "albums") {
        const r = m.music.listAlbums(scope, page);
        put(
          "albums",
          r.albums.map((x) => trimAlbum(ctx, x)),
          r.total,
        );
      } else if (k === "artists") {
        const r = m.music.listArtists(scope, page);
        put(
          "artists",
          r.artists.map((x) => ({
            id: x.id,
            name: x.name,
            albumCount: x.albumCount,
            trackCount: x.trackCount,
            url: ctx.link(`/music/artists/${encodeURIComponent(x.id)}`),
          })),
          r.total,
        );
      } else if (k === "genres") {
        const needle = normName(a.query).replace(/[%_\\]/g, "");
        const g = needle ? m.music.searchGenres(scope, needle, a.limit) : [];
        put(
          "genres",
          g.map((x) => ({
            id: x.id,
            name: x.name,
            albumCount: x.albumCount,
            trackCount: x.trackCount,
          })),
        );
      } else if (k === "playlists") {
        put(
          "playlists",
          m.playlists.search(ctx.user.id, scope, a.query, a.limit).map((p) => trimPlaylist(ctx, p)),
        );
      } else if (k === "books") {
        const r = m.items.list(ctx.user.id, {
          libraryIds: ctx.libraryIds("book"),
          q: a.query,
          limit: a.limit,
          offset,
        });
        put(
          "books",
          r.items.map((b) => ({
            id: b.id,
            title: b.title,
            authors: b.authors.map((p) => p.name),
            narrators: b.narrators.map((p) => p.name),
            durationMs: b.durationMs,
            progress: b.progress,
            url: ctx.link(`/books/${encodeURIComponent(b.id)}`),
          })),
          r.total,
        );
      } else if (k === "sermons") {
        const r = m.sermons.list(ctx.user.id, {
          libraryIds: m.sermons.sermonLibraries(ctx.libraryIds("sermon")),
          q: a.query,
          limit: a.limit,
          offset,
        });
        put(
          "sermons",
          r.items.map((s) => ({
            id: s.id,
            title: s.title,
            preacher: s.preacher?.name ?? null,
            series: s.series?.name ?? null,
            preachedOn: s.preachedOn,
            durationMs: s.durationMs,
            progress: s.progress,
            url: ctx.link(`/sermons/${encodeURIComponent(s.id)}`),
          })),
          r.total,
        );
      } else if (k === "podcasts" && m.podcasts) {
        const r = m.podcasts.queries.search(ctx.user.id, ctx.podcastScope(), a.query, a.limit);
        put(
          "podcasts",
          (r?.podcasts ?? []).map((p) => ({
            id: p.id,
            title: p.title,
            author: p.author,
            followed: p.followed,
            url: ctx.link(`/podcasts/${encodeURIComponent(p.id)}`),
          })),
        );
        out.episodes = withinBudget(
          (r?.episodes ?? []).map((e) => ({
            id: e.id,
            podcastId: e.podcastId,
            podcast: e.podcastTitle,
            title: e.title,
            pubDate: e.pubDate,
            durationMs: e.durationMs,
          })),
          budget,
        ).items;
      }
    }
    out.nextCursor = single ? nextOffsetCursor(offset, returned, total, more) : null;
    return result("Search done.", out);
  },
});

const getAlbum = defineTool({
  name: "get_album",
  title: "Get an album",
  description: `One album with its tracks in play order.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpGetAlbumInput,
  output: Loose({ album: McpAlbum, tracks: z.array(McpTrack) }),
  available: hasMedia,
  run(a, ctx) {
    const d = ctx.media().music.getAlbum(ctx.musicScope(), a.albumId);
    if (!d) throw notFound("album");
    const all = trimTracks(ctx, d.tracks);
    const f = withinBudget(all);
    return result(`Album with ${d.trackCount} tracks.`, {
      album: { ...trimAlbum(ctx, d), genres: d.genres.map((g) => g.name), discCount: d.discCount },
      tracks: f.items,
      omittedTracks: f.dropped,
    });
  },
});

const getArtist = defineTool({
  name: "get_artist",
  title: "Get an artist",
  description: `One artist with their albums and the albums they appear on.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpGetArtistInput,
  output: Loose({ artist: Loose({ id: z.string(), name: z.string() }), albums: z.array(McpAlbum) }),
  available: hasMedia,
  run(a, ctx) {
    const d = ctx.media().music.getArtist(ctx.musicScope(), a.artistId);
    if (!d) throw notFound("artist");
    const albums = withinBudget(
      d.albums.map((x) => trimAlbum(ctx, x)),
      10_000,
    );
    const appearsOn = withinBudget(
      d.appearsOn.map((x) => trimAlbum(ctx, x)),
      8_000,
    );
    return result(`Artist with ${d.artist.albumCount} albums.`, {
      artist: {
        id: d.artist.id,
        name: d.artist.name,
        albumCount: d.artist.albumCount,
        trackCount: d.artist.trackCount,
        url: ctx.link(`/music/artists/${encodeURIComponent(d.artist.id)}`),
      },
      albums: albums.items,
      appearsOn: appearsOn.items,
      omittedAlbums: albums.dropped + appearsOn.dropped,
    });
  },
});

const getGenre = defineTool({
  name: "get_genre",
  title: "Get a genre",
  description: `One genre with its albums and a page of its tracks.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpGetGenreInput,
  output: Loose({
    genre: Loose({ id: z.string(), name: z.string() }),
    tracks: z.array(McpTrack),
    ...Page,
  }),
  available: hasMedia,
  run(a, ctx) {
    const offset = offsetOf(a.cursor);
    const d = ctx.media().music.getGenre(ctx.musicScope(), a.genreId, { limit: a.limit, offset });
    if (!d) throw notFound("genre");
    const tracks = withinBudget(trimTracks(ctx, d.tracks), 14_000);
    const albums = withinBudget(
      d.albums.map((x) => trimAlbum(ctx, x)),
      5_000,
    );
    return result(`Genre with ${d.total} tracks.`, {
      genre: {
        id: d.genre.id,
        name: d.genre.name,
        albumCount: d.genre.albumCount,
        trackCount: d.genre.trackCount,
      },
      albums: albums.items,
      tracks: tracks.items,
      total: d.total,
      nextCursor: nextOffsetCursor(offset, tracks.items.length, d.total),
    });
  },
});

const browseMusic = defineTool({
  name: "browse_music",
  title: "Browse music",
  description: `Browse albums: "recent" (newest first), "years" (albums by release-year range, yearFrom/yearTo) or "genres" (every genre with counts).${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpBrowseMusicInput,
  output: Loose({ view: z.string(), ...Page }),
  available: hasMedia,
  run(a, ctx) {
    const m = ctx.media();
    const scope = ctx.musicScope();
    const offset = offsetOf(a.cursor);
    if (a.view === "genres") {
      const all = m.music.listGenres(scope);
      const slice = all.slice(offset, offset + a.limit).map((g) => ({
        id: g.id,
        name: g.name,
        albumCount: g.albumCount,
        trackCount: g.trackCount,
      }));
      const f = withinBudget(slice);
      return result(`${all.length} genres.`, {
        view: a.view,
        genres: f.items,
        total: all.length,
        nextCursor: nextOffsetCursor(offset, f.items.length, all.length),
      });
    }
    const r = m.music.listAlbums(scope, {
      limit: a.limit,
      offset,
      ...(a.view === "years"
        ? { sort: "year" as const, order: "asc" as const, yearFrom: a.yearFrom, yearTo: a.yearTo }
        : { sort: "added" as const, order: "desc" as const }),
    });
    const f = withinBudget(r.albums.map((x) => trimAlbum(ctx, x)));
    return result(`${r.total} albums.`, {
      view: a.view,
      albums: f.items,
      total: r.total,
      nextCursor: nextOffsetCursor(offset, f.items.length, r.total),
    });
  },
});

const listPlaylists = defineTool({
  name: "list_playlists",
  title: "List playlists",
  description: `The member's playlists: manual, smart and (optionally) Liked Songs.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpListPlaylistsInput,
  output: Loose({ playlists: z.array(McpPlaylistRef), ...Page }),
  available: hasMedia,
  run(a, ctx) {
    const m = ctx.media();
    const scope = ctx.musicScope();
    const offset = offsetOf(a.cursor);
    const all = m.playlists.list(ctx.user.id, scope);
    if (a.includeLiked) all.unshift(m.likes.summary(ctx.user.id, scope));
    const f = withinBudget(all.slice(offset, offset + a.limit).map((p) => trimPlaylist(ctx, p)));
    return result(`${all.length} playlists.`, {
      playlists: f.items,
      total: all.length,
      nextCursor: nextOffsetCursor(offset, f.items.length, all.length),
    });
  },
});

const getPlaylist = defineTool({
  name: "get_playlist",
  title: "Get a playlist",
  description: `One playlist (manual, smart or "liked") with a page of its tracks. Smart playlists include their rules.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpGetPlaylistInput,
  output: Loose({ playlist: McpPlaylistRef, tracks: z.array(McpTrack), ...Page }),
  available: hasMedia,
  run(a, ctx) {
    const m = ctx.media();
    const scope = ctx.musicScope();
    const offset = offsetOf(a.cursor);
    if (a.playlistId === "liked") {
      const r = m.likes.list(ctx.user.id, scope, { limit: a.limit, offset });
      const tracks = withinBudget(trimTracks(ctx, r.tracks));
      return result(`Liked Songs: ${r.total} tracks.`, {
        playlist: trimPlaylist(ctx, m.likes.summary(ctx.user.id, scope)),
        tracks: tracks.items,
        total: r.total,
        nextCursor: nextOffsetCursor(offset, tracks.items.length, r.total),
      });
    }
    const p = m.playlists.get(ctx.user.id, scope, a.playlistId);
    if (!p) throw notFound("playlist");
    const tracks = withinBudget(trimTracks(ctx, p.tracks.slice(offset, offset + a.limit)));
    return result(`Playlist with ${p.trackCount} tracks.`, {
      playlist: trimPlaylist(ctx, p),
      ...(p.rules ? { rules: p.rules } : {}),
      unavailableCount: p.unavailableCount,
      tracks: tracks.items,
      total: p.tracks.length,
      nextCursor: nextOffsetCursor(offset, tracks.items.length, p.tracks.length),
    });
  },
});

const listeningStats = defineTool({
  name: "listening_stats",
  title: "Listening statistics",
  description: `What the member listened to over a period (7d, 30d, 90d, 365d, all): play count, listening time, top tracks, artists, albums and genres.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpListeningStatsInput,
  output: Loose({ period: z.string(), plays: z.number(), listenedMs: z.number() }),
  available: hasMedia,
  run(a, ctx) {
    const s = statsOf(ctx).listening(ctx.user.id, ctx.musicScope(), a.period, a.topLimit);
    const tracks = trimTracks(
      ctx,
      s.topTracks.map((t) => t.track),
    );
    return result(`${s.plays} plays over ${a.period}.`, {
      period: s.period,
      since: s.since,
      plays: s.plays,
      listenedMs: s.listenedMs,
      topTracks: s.topTracks.map((t, i) => ({ ...(tracks[i] as object), plays: t.plays })),
      topArtists: s.topArtists,
      topAlbums: s.topAlbums.map((x) => ({ ...trimAlbum(ctx, x.album), plays: x.plays })),
      topGenres: s.topGenres,
    });
  },
});

const recentlyPlayed = defineTool({
  name: "recently_played",
  title: "Recently played",
  description: `The member's latest plays, newest first, with when and from which album or playlist.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpRecentlyPlayedInput,
  output: Loose({ plays: z.array(Loose({ at: z.number(), track: McpTrack })), ...Page }),
  available: hasMedia,
  run(a, ctx) {
    const offset = offsetOf(a.cursor);
    const r = statsOf(ctx).recent(ctx.user.id, ctx.musicScope(), { limit: a.limit, offset });
    const tracks = trimTracks(
      ctx,
      r.plays.map((p) => p.track),
    );
    const plays = withinBudget(
      r.plays.map((p, i) => ({
        at: p.at,
        listenedMs: p.listenedMs,
        context: p.contextType ? { type: p.contextType, id: p.contextId } : null,
        track: tracks[i] as McpTrack,
      })),
    );
    return result(`${r.total} plays in history.`, {
      plays: plays.items,
      total: r.total,
      nextCursor: nextOffsetCursor(offset, plays.items.length, r.total),
    });
  },
});

const listLiked = defineTool({
  name: "list_liked",
  title: "Liked tracks",
  description: `The member's liked tracks, newest first.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpListLikedInput,
  output: Loose({ tracks: z.array(McpTrack), total: z.number(), ...Page }),
  available: hasMedia,
  run(a, ctx) {
    const offset = offsetOf(a.cursor);
    const r = ctx.media().likes.list(ctx.user.id, ctx.musicScope(), { limit: a.limit, offset });
    const tracks = withinBudget(trimTracks(ctx, r.tracks));
    return result(`${r.total} liked tracks.`, {
      tracks: tracks.items,
      total: r.total,
      unavailableCount: r.unavailableCount,
      nextCursor: nextOffsetCursor(offset, tracks.items.length, r.total),
    });
  },
});

const suggestTracks = defineTool({
  name: "suggest_tracks",
  title: "Suggest tracks",
  description: `Radio-style suggestions (up to 100 tracks) from a seed: a track, album, artist, genre, the liked songs, or a few tracks. Nothing is played or saved.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  input: McpSuggestTracksInput,
  output: Loose({ tracks: z.array(McpTrack), seedTitle: z.string() }),
  available: hasMedia,
  run(a, ctx) {
    const s = suggest(ctx, a);
    const f = withinBudget(trimTracks(ctx, s.tracks));
    return result(`${f.items.length} suggestions.`, {
      seedTitle: s.seedTitle,
      tracks: f.items,
      omittedTracks: f.dropped,
    });
  },
});

const previewSmartPlaylist = defineTool({
  name: "preview_smart_playlist",
  title: "Preview a smart playlist",
  description: `Run smart-playlist rules without saving: the total and the first 50 tracks. Rules: match all|any, up to 20 rules {field, op, value}, a sort and a limit. Text fields (genre, artist, albumArtist, album, title) take is/isNot/contains/notContains; year, plays and durationSec take eq/lt/gt/between; added and lastPlayed take inLastDays/notInLastDays (lastPlayed also "never"); liked takes is; library and albumType take is/isNot.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  input: McpPreviewSmartPlaylistInput,
  output: Loose({ total: z.number(), tracks: z.array(McpTrack) }),
  available: hasMedia,
  run(a, ctx) {
    const r = ctx.media().playlists.preview(ctx.user.id, ctx.musicScope(), a.rules);
    const f = withinBudget(trimTracks(ctx, r.tracks));
    return result(`${r.total} tracks match.`, { total: r.total, tracks: f.items });
  },
});

const booksInProgress = defineTool({
  name: "books_in_progress",
  title: "Books and episodes in progress",
  description: `Audiobooks (and, on the first page, podcast episodes) the member has started and not finished, with progress and when they last listened.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpBooksInProgressInput,
  output: Loose({ items: z.array(Loose({ kind: z.string(), id: z.string() })), ...Page }),
  available: hasMedia,
  run(a, ctx) {
    const m = ctx.media();
    const offset = offsetOf(a.cursor);
    const r = m.items.list(ctx.user.id, {
      libraryIds: ctx.libraryIds("book"),
      status: "inprogress",
      sort: "progress",
      order: "desc",
      limit: a.limit,
      offset,
    });
    const items: Record<string, unknown>[] = r.items.map((b) => ({
      kind: "book",
      id: b.id,
      title: b.title,
      authors: b.authors.map((p) => p.name),
      positionMs: b.progress?.positionMs ?? 0,
      durationMs: b.durationMs,
      percent:
        b.durationMs > 0 ? Math.round(((b.progress?.positionMs ?? 0) / b.durationMs) * 100) : 0,
      lastListenedAt: b.progress?.updatedAt ?? null,
      url: ctx.link(`/books/${encodeURIComponent(b.id)}`),
    }));
    if (offset === 0 && m.podcasts) {
      for (const e of m.podcasts.queries.home(ctx.user.id, ctx.podcastScope()).continueListening) {
        items.push({
          kind: "episode",
          id: e.id,
          title: e.title,
          podcast: e.podcastTitle,
          positionMs: e.progress?.positionMs ?? 0,
          durationMs: e.durationMs,
          percent:
            e.durationMs && e.durationMs > 0
              ? Math.round(((e.progress?.positionMs ?? 0) / e.durationMs) * 100)
              : 0,
          lastListenedAt: e.progress?.updatedAt ?? null,
          url: ctx.link(`/podcasts/${encodeURIComponent(e.podcastId)}`),
        });
      }
    }
    const f = withinBudget(items);
    return result(`${f.items.length} in progress.`, {
      items: f.items,
      total: r.total,
      nextCursor: nextOffsetCursor(offset, r.items.length, r.total, f.dropped > 0),
    });
  },
});

const listPodcasts = defineTool({
  name: "list_podcasts",
  title: "Podcasts",
  description: `Followed podcasts (or all, with followedOnly=false) and, on the first page, new episodes of followed shows.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpListPodcastsInput,
  output: Loose({ podcasts: z.array(Loose({ id: z.string() })), ...Page }),
  available: hasPodcasts,
  run(a, ctx) {
    const q = ctx.media().podcasts?.queries;
    if (!q) throw notFound("podcasts");
    const offset = offsetOf(a.cursor);
    const scope = ctx.podcastScope();
    const r = q.listPodcasts(ctx.user.id, scope, {
      followed: a.followedOnly,
      limit: a.limit,
      offset,
    });
    const pods = withinBudget(
      r.podcasts.map((p) => ({
        id: p.id,
        title: p.title,
        author: p.author,
        episodeCount: p.episodeCount,
        unplayedCount: p.unplayedCount,
        followed: p.followed,
        latestEpisodeAt: p.latestEpisodeAt,
        url: ctx.link(`/podcasts/${encodeURIComponent(p.id)}`),
      })),
      12_000,
    );
    const out: Record<string, unknown> = {
      podcasts: pods.items,
      total: r.total,
      nextCursor: nextOffsetCursor(offset, pods.items.length, r.total),
    };
    if (a.includeNewEpisodes && offset === 0) {
      out.newEpisodes = withinBudget(
        q.home(ctx.user.id, scope).newEpisodes.map((e) => ({
          id: e.id,
          podcastId: e.podcastId,
          podcast: e.podcastTitle,
          title: e.title,
          pubDate: e.pubDate,
          durationMs: e.durationMs,
        })),
        7_000,
      ).items;
    }
    return result(`${r.total} podcasts.`, out);
  },
});

/** Descriptions are already plain text (`htmlToText` at feed ingest, capped there); only shorten. */
function capText(text: string | null, max: number): string | null {
  if (!text) return null;
  if (text.length <= max) return text;
  // Never cut a surrogate pair in half.
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return `${text.slice(0, end)}…`;
}

const sermonOut = (ctx: ToolCtx, s: SermonSummary) => ({
  id: s.id,
  title: s.title,
  preacher: s.preacher?.name ?? null,
  preacherId: s.preacher?.id ?? null,
  series: s.series?.name ?? null,
  seriesId: s.series?.id ?? null,
  preachedOn: s.preachedOn,
  durationMs: s.durationMs,
  progress: s.progress,
  url: ctx.link(`/sermons/${encodeURIComponent(s.id)}`),
});

const listSermons = defineTool({
  name: "list_sermons",
  title: "Sermons",
  description: `Browse sermons, newest first by default. Filter by preacherId, seriesId, words (query) or status (unplayed, inprogress, played). The first page also lists the preachers and series with ids and counts (preachersTotal/seriesTotal appear when the lists are cut short; use query to narrow). Sermons are their own section: books tools never return them.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpListSermonsInput,
  output: Loose({ sermons: z.array(Loose({ id: z.string() })), ...Page }),
  available: hasMedia,
  run(a, ctx) {
    const m = ctx.media();
    if (a.query !== undefined && ftsQuery(a.query) === null) {
      throw refuse("invalid_request", "query has no searchable characters");
    }
    const offset = offsetOf(a.cursor);
    const libraryIds = m.sermons.sermonLibraries(ctx.libraryIds("sermon"));
    const r = m.sermons.list(ctx.user.id, {
      libraryIds,
      preacher: a.preacherId,
      series: a.seriesId,
      q: a.query,
      status: a.status,
      sort: a.sort,
      limit: a.limit,
      offset,
    });
    const items = withinBudget(
      r.items.map((s) => sermonOut(ctx, s)),
      offset === 0 ? 15_000 : 20_000,
    );
    const out: Record<string, unknown> = {
      sermons: items.items,
      total: r.total,
      nextCursor: nextOffsetCursor(offset, items.items.length, r.total),
    };
    if (offset === 0) {
      const f = m.sermons.facets(libraryIds, a.preacherId);
      const preachers = withinBudget(f.preachers, 3_000);
      const series = withinBudget(f.series, 3_000);
      out.preachers = preachers.items;
      out.series = series.items;
      if (preachers.items.length < f.preachers.length) out.preachersTotal = f.preachers.length;
      if (series.items.length < f.series.length) out.seriesTotal = f.series.length;
    }
    return result(`${r.total} sermon${r.total === 1 ? "" : "s"}.`, out);
  },
});

const getSermon = defineTool({
  name: "get_sermon",
  title: "Get a sermon",
  description: `One sermon: title, preacher, series, date preached, length, the member's progress and its files.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpGetSermonInput,
  output: Loose({ sermon: Loose({ id: z.string() }) }),
  available: hasMedia,
  run(a, ctx) {
    const m = ctx.media();
    const libraryIds = m.sermons.sermonLibraries(ctx.libraryIds("sermon"));
    const d = m.sermons.get(ctx.user.id, libraryIds, a.sermonId, () => false);
    if (!d) throw notFound("sermon");
    return result(`Sermon: ${d.files.length} file${d.files.length === 1 ? "" : "s"}.`, {
      sermon: {
        ...sermonOut(ctx, d),
        files: d.files.length,
        addedAt: d.addedAt,
      },
    });
  },
});

const getPodcast = defineTool({
  name: "get_podcast",
  title: "Get a podcast",
  description: `One podcast with its description, feed status and a page of episodes (newest first by default; unplayedOnly narrows to unplayed). Episode ids feed get_episode and mark_finished.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpGetPodcastInput,
  output: Loose({
    podcast: Loose({ id: z.string() }),
    episodes: z.array(Loose({ id: z.string() })),
    ...Page,
  }),
  available: hasPodcasts,
  run(a, ctx) {
    const q = ctx.media().podcasts?.queries;
    if (!q) throw notFound("podcasts");
    const scope = ctx.podcastScope();
    const p = q.getPodcast(ctx.user.id, scope, a.podcastId);
    if (!p) throw notFound("podcast");
    const offset = offsetOf(a.cursor);
    const eps = q.listEpisodes(ctx.user.id, scope, a.podcastId, {
      sort: a.sort,
      filter: a.unplayedOnly ? "unplayed" : "all",
      limit: a.limit,
      offset,
    });
    if (!eps) throw notFound("podcast");
    const episodes = withinBudget(
      eps.episodes.map((e) => ({
        id: e.id,
        title: e.title,
        pubDate: e.pubDate,
        durationMs: e.durationMs,
        season: e.season,
        number: e.number,
        type: e.type,
        progress: e.progress,
      })),
      16_000,
    );
    return result(`Podcast: ${eps.total} episodes.`, {
      podcast: {
        id: p.id,
        title: p.title,
        author: p.author,
        description: capText(p.description, 1_500),
        siteUrl: p.siteUrl,
        episodeCount: p.episodeCount,
        unplayedCount: p.unplayedCount,
        followed: p.followed,
        latestEpisodeAt: p.latestEpisodeAt,
        lastPolledAt: p.lastPolledAt,
        feedStatus: p.feedStatus,
        canRefresh: p.canManage,
        url: ctx.link(`/podcasts/${encodeURIComponent(p.id)}`),
      },
      episodes: episodes.items,
      total: eps.total,
      nextCursor: nextOffsetCursor(offset, episodes.items.length, eps.total),
    });
  },
});

const getEpisode = defineTool({
  name: "get_episode",
  title: "Get a podcast episode",
  description: `One podcast episode with its show notes (plain text, up to 4,000 characters), length and the member's progress.${UNTRUSTED}`,
  scope: "library:read",
  kind: "read",
  idempotent: true,
  input: McpGetEpisodeInput,
  output: Loose({ episode: Loose({ id: z.string() }) }),
  available: hasPodcasts,
  run(a, ctx) {
    const q = ctx.media().podcasts?.queries;
    if (!q) throw notFound("podcasts");
    const e = q.getEpisode(ctx.user.id, ctx.podcastScope(), a.episodeId);
    if (!e) throw notFound("episode");
    return result("Episode.", {
      episode: {
        id: e.id,
        podcastId: e.podcastId,
        podcast: e.podcastTitle,
        title: e.title,
        pubDate: e.pubDate,
        durationMs: e.durationMs,
        season: e.season,
        number: e.number,
        type: e.type,
        progress: e.progress,
        notes: capText(e.description, 4_000),
        url: ctx.link(`/podcasts/${encodeURIComponent(e.podcastId)}`),
      },
    });
  },
});

// ---------------------------------------------------------------------------------------------------
// library:write
// ---------------------------------------------------------------------------------------------------

const WriteOut = Loose({ playlist: McpPlaylistRef });

const createPlaylist = defineTool({
  name: "create_playlist",
  title: "Create a playlist",
  description:
    "Create a manual playlist from track ids and/or album ids (an album adds all its tracks in order). Changes the member's real library. Answers the new playlist and a link.",
  scope: "library:write",
  kind: "write",
  input: McpCreatePlaylistInput,
  output: Loose({ playlist: McpPlaylistRef, skipped: z.number() }),
  available: hasMedia,
  run(a, ctx) {
    const ids = expandAlbums(ctx, a.trackIds, a.albumIds);
    const p = ctx.media().playlists.create(ctx.user.id, ctx.musicScope(), {
      name: a.name,
      trackIds: ids,
    });
    ctx.audit("mcp.write", { details: { tool: "create_playlist", playlistId: p.id } });
    return result(`Created a playlist with ${p.trackCount} tracks.`, {
      playlist: trimPlaylist(ctx, p),
      skipped: p.skipped,
    });
  },
});

const addToPlaylist = defineTool({
  name: "add_to_playlist",
  title: "Add to a playlist",
  description:
    "Append track ids and/or album ids to a manual playlist. Tracks already in it are skipped; the playlist cap applies. Smart playlists cannot be added to.",
  scope: "library:write",
  kind: "write",
  input: McpAddToPlaylistInput,
  output: Loose({ added: z.number(), skipped: z.number() }),
  available: hasMedia,
  run(a, ctx) {
    const ids = expandAlbums(ctx, a.trackIds, a.albumIds);
    if (ids.length === 0) throw refuse("invalid_request", "send trackIds or albumIds");
    const r = ctx.media().playlists.addTracks(ctx.user.id, ctx.musicScope(), a.playlistId, {
      trackIds: ids,
    });
    if (!r) throw notFound("playlist");
    ctx.audit("mcp.write", {
      details: { tool: "add_to_playlist", playlistId: a.playlistId, added: r.added },
    });
    return result(`Added ${r.added}, skipped ${r.skipped}.`, {
      ...r,
      url: ctx.link(`/music/playlists/${encodeURIComponent(a.playlistId)}`),
    });
  },
});

const reorderPlaylist = defineTool({
  name: "reorder_playlist",
  title: "Reorder a playlist",
  description:
    "Set the order of a manual playlist. trackIds must be exactly the playlist's current tracks in the new order; a request that drops or adds a track is refused (fetch the playlist first).",
  scope: "library:write",
  kind: "write",
  idempotent: true,
  input: McpReorderPlaylistInput,
  output: WriteOut,
  available: hasMedia,
  run(a, ctx) {
    const p = ctx
      .media()
      .playlists.reorder(ctx.user.id, ctx.musicScope(), a.playlistId, a.trackIds);
    if (!p) throw notFound("playlist");
    ctx.audit("mcp.write", { details: { tool: "reorder_playlist", playlistId: p.id } });
    return result("Playlist reordered.", { playlist: trimPlaylist(ctx, p) });
  },
});

const removeFromPlaylist = defineTool({
  name: "remove_from_playlist",
  title: "Remove tracks from a playlist",
  description:
    "Take up to 500 tracks out of one of the member's manual playlists. The tracks stay in the library. Smart playlists are refused (change their rules instead). Confirm with the member first.",
  scope: "library:write",
  kind: "write",
  idempotent: true,
  destructive: true,
  input: McpRemoveFromPlaylistInput,
  output: Loose({ playlist: McpPlaylistRef, removed: z.number(), notInPlaylist: z.number() }),
  available: hasMedia,
  run(a, ctx) {
    const m = ctx.media();
    if (a.playlistId === "liked") {
      throw refuse("invalid_request", "to take tracks out of Liked Songs, use unlike_tracks");
    }
    const scope = ctx.musicScope();
    const before = m.playlists.get(ctx.user.id, scope, a.playlistId);
    if (!before) throw notFound("playlist");
    const ids = [...new Set(a.trackIds)];
    // run() is synchronous on one process, so nothing interleaves between the counts and removals.
    for (const trackId of ids) {
      if (!m.playlists.removeTrack(ctx.user.id, a.playlistId, trackId)) throw notFound("playlist");
    }
    const after = m.playlists.get(ctx.user.id, scope, a.playlistId);
    if (!after) throw notFound("playlist");
    const removed =
      before.trackCount + before.unavailableCount - (after.trackCount + after.unavailableCount);
    ctx.audit("mcp.write", {
      details: {
        tool: "remove_from_playlist",
        playlistId: after.id,
        removed,
        trackIds: ids.slice(0, 50),
      },
    });
    return result(`Removed ${removed} track${removed === 1 ? "" : "s"}.`, {
      playlist: trimPlaylist(ctx, after),
      removed,
      notInPlaylist: ids.length - removed,
    });
  },
});

const deletePlaylist = defineTool({
  name: "delete_playlist",
  title: "Delete a playlist",
  description:
    "Delete one of the member's own playlists (manual or smart). The tracks stay in the library; Liked Songs can't be deleted. This can't be undone, so confirm with the member first. confirmName must be the playlist's exact current name.",
  scope: "library:write",
  kind: "write",
  destructive: true,
  input: McpDeletePlaylistInput,
  output: Loose({ deleted: Loose({ id: z.string(), name: z.string() }) }),
  available: hasMedia,
  run(a, ctx) {
    const m = ctx.media();
    if (a.playlistId === "liked") throw refuse("invalid_request", "Liked Songs can't be deleted");
    const p = m.playlists.ownedRef(ctx.user.id, a.playlistId);
    if (!p) throw notFound("playlist");
    if (p.name !== a.confirmName) {
      throw refuse("invalid_request", "confirmName does not match the playlist's current name");
    }
    m.playlists.delete(ctx.user.id, p.id);
    ctx.audit("mcp.write", {
      details: { tool: "delete_playlist", playlistId: p.id, name: p.name, kind: p.kind },
    });
    return result("Playlist deleted.", { deleted: { id: p.id, name: p.name } });
  },
});

const renamePlaylist = defineTool({
  name: "rename_playlist",
  title: "Rename a playlist",
  description: "Rename a playlist (names are unique per member).",
  scope: "library:write",
  kind: "write",
  idempotent: true,
  input: McpRenamePlaylistInput,
  output: WriteOut,
  available: hasMedia,
  run(a, ctx) {
    const p = ctx.media().playlists.rename(ctx.user.id, ctx.musicScope(), a.playlistId, a.name);
    if (!p) throw notFound("playlist");
    ctx.audit("mcp.write", { details: { tool: "rename_playlist", playlistId: p.id } });
    return result("Playlist renamed.", { playlist: trimPlaylist(ctx, p) });
  },
});

const setPlaylistCover = defineTool({
  name: "set_playlist_cover",
  title: "Set a playlist cover",
  description: "Use an album's artwork as the playlist cover, or pass albumId null to clear it.",
  scope: "library:write",
  kind: "write",
  idempotent: true,
  input: McpSetPlaylistCoverInput,
  output: WriteOut,
  available: hasMedia,
  run(a, ctx) {
    const p = ctx
      .media()
      .playlists.update(ctx.user.id, ctx.musicScope(), a.playlistId, { coverAlbumId: a.albumId });
    if (!p) throw notFound("playlist");
    ctx.audit("mcp.write", { details: { tool: "set_playlist_cover", playlistId: p.id } });
    return result(a.albumId ? "Cover set." : "Cover cleared.", { playlist: trimPlaylist(ctx, p) });
  },
});

const createSmartPlaylist = defineTool({
  name: "create_smart_playlist",
  title: "Create a smart playlist",
  description:
    "Create a smart playlist from rules that re-evaluate each time it is opened. Rules: match all|any, up to 20 rules {field, op, value}, a sort {field, order} and a limit (default 100, max 500). Text fields (genre, artist, albumArtist, album, title): is/isNot/contains/notContains. Numeric fields (year, plays, durationSec): eq/lt/gt/between (value [min,max]). added and lastPlayed: inLastDays/notInLastDays (days); lastPlayed also op never. liked: is true|false. library: is/isNot with a library id. albumType: is/isNot album|ep|single|compilation. Sort fields: added, title, artist, album, year, plays, lastPlayed, liked, random.",
  scope: "library:write",
  kind: "write",
  input: McpCreateSmartPlaylistInput,
  output: WriteOut,
  available: hasMedia,
  run(a, ctx) {
    const p = ctx.media().playlists.create(ctx.user.id, ctx.musicScope(), {
      name: a.name,
      rules: a.rules,
    });
    ctx.audit("mcp.write", { details: { tool: "create_smart_playlist", playlistId: p.id } });
    return result("Smart playlist created.", { playlist: trimPlaylist(ctx, p) });
  },
});

const updateSmartPlaylist = defineTool({
  name: "update_smart_playlist",
  title: "Update a smart playlist",
  description:
    "Rename a smart playlist and/or replace its rules (same rule format as create_smart_playlist).",
  scope: "library:write",
  kind: "write",
  idempotent: true,
  input: McpUpdateSmartPlaylistInput,
  output: WriteOut,
  available: hasMedia,
  run(a, ctx) {
    const p = ctx.media().playlists.update(ctx.user.id, ctx.musicScope(), a.playlistId, {
      name: a.name,
      rules: a.rules,
    });
    if (!p) throw notFound("playlist");
    ctx.audit("mcp.write", { details: { tool: "update_smart_playlist", playlistId: p.id } });
    return result("Smart playlist updated.", { playlist: trimPlaylist(ctx, p) });
  },
});

const freezeSmartPlaylist = defineTool({
  name: "freeze_smart_playlist",
  title: "Save a smart playlist as a manual one",
  description:
    'Create a new manual playlist "<name> (saved)" holding the smart playlist\'s current tracks. The smart playlist is unchanged.',
  scope: "library:write",
  kind: "write",
  input: McpFreezeSmartPlaylistInput,
  output: WriteOut,
  available: hasMedia,
  run(a, ctx) {
    const p = ctx.media().playlists.freeze(ctx.user.id, ctx.musicScope(), a.playlistId);
    if (!p) throw notFound("playlist");
    ctx.audit("mcp.write", {
      details: { tool: "freeze_smart_playlist", playlistId: a.playlistId, newPlaylistId: p.id },
    });
    return result("Saved as a new manual playlist.", { playlist: trimPlaylist(ctx, p) });
  },
});

const saveSuggestions = defineTool({
  name: "save_suggestions_as_playlist",
  title: "Save suggestions as a playlist",
  description:
    "Run the radio engine for a seed (like suggest_tracks) and save the result as a new playlist in one call.",
  scope: "library:write",
  kind: "write",
  input: McpSaveSuggestionsInput,
  output: Loose({ playlist: McpPlaylistRef, skipped: z.number() }),
  available: hasMedia,
  run(a, ctx) {
    const s = suggest(ctx, a);
    if (s.tracks.length === 0) throw refuse("no_suggestions", "no tracks to suggest for that seed");
    const p = ctx.media().playlists.create(ctx.user.id, ctx.musicScope(), {
      name: a.name,
      trackIds: s.tracks.map((t) => t.id),
    });
    ctx.audit("mcp.write", { details: { tool: "save_suggestions_as_playlist", playlistId: p.id } });
    return result(`Saved ${p.trackCount} suggested tracks as a new playlist.`, {
      playlist: trimPlaylist(ctx, p),
      skipped: p.skipped,
    });
  },
});

const likeTracks = defineTool({
  name: "like_tracks",
  title: "Like tracks",
  description: "Like up to 200 tracks. Tracks the member cannot reach are skipped.",
  scope: "library:write",
  kind: "write",
  idempotent: true,
  input: McpLikeTracksInput,
  output: Loose({ changed: z.number(), skipped: z.number() }),
  available: hasMedia,
  run(a, ctx) {
    const r = ctx.media().likes.bulk(ctx.user.id, ctx.musicScope(), a.trackIds, true);
    ctx.audit("mcp.write", { details: { tool: "like_tracks", changed: r.changed } });
    return result(`Liked ${r.changed}, skipped ${r.skipped}.`, {
      changed: r.changed,
      skipped: r.skipped,
    });
  },
});

const unlikeTracks = defineTool({
  name: "unlike_tracks",
  title: "Unlike tracks",
  description: "Remove up to 200 tracks from the member's likes.",
  scope: "library:write",
  kind: "write",
  idempotent: true,
  input: McpUnlikeTracksInput,
  output: Loose({ changed: z.number() }),
  available: hasMedia,
  run(a, ctx) {
    const r = ctx.media().likes.bulk(ctx.user.id, ctx.musicScope(), a.trackIds, false);
    ctx.audit("mcp.write", { details: { tool: "unlike_tracks", changed: r.changed } });
    return result(`Unliked ${r.changed}.`, { changed: r.changed });
  },
});

const followPodcast = defineTool({
  name: "follow_podcast",
  title: "Follow a podcast",
  description:
    "Follow a podcast that is already in the library (podcastId), or add a new show by RSS feedUrl (plus libraryId when there is more than one podcast library) and follow it. Feeds are fetched by the server's guarded fetcher.",
  scope: "library:write",
  kind: "write",
  idempotent: true,
  openWorld: true,
  input: McpFollowPodcastInput,
  output: Loose({ podcastId: z.string(), followed: z.literal(true) }),
  available: hasPodcasts,
  async run(a, ctx) {
    const p = ctx.media().podcasts;
    if (!p) throw notFound("podcasts");
    const scope = ctx.podcastScope();
    if (a.podcastId !== undefined) {
      if (!p.queries.podcastRef(scope.libraryIds, a.podcastId)) throw notFound("podcast");
      p.service.follow(ctx.user.id, a.podcastId);
      ctx.audit("mcp.write", { details: { tool: "follow_podcast", podcastId: a.podcastId } });
      return result("Following.", {
        podcastId: a.podcastId,
        followed: true,
        url: ctx.link(`/podcasts/${encodeURIComponent(a.podcastId)}`),
      });
    }
    // Feed URLs come from untrusted text; a connection that can also change access must not add them.
    if (ctx.auth.scopes.includes("admin:write")) {
      throw refuse(
        "forbidden",
        "adding a show by feed URL is not allowed on a connection with admin write access; add the feed in the SoundBucket app, or use a connection without admin access",
      );
    }
    const libraryId =
      a.libraryId ?? (scope.libraryIds.length === 1 ? scope.libraryIds[0] : undefined);
    if (libraryId === undefined) {
      throw refuse("library_required", "say which podcast library to add the feed to (libraryId)");
    }
    if (!scope.libraryIds.includes(libraryId)) throw notFound("library");
    p.service.requireEnabled();
    const lim = ctx.env.h.svc.rateLimiters.feedWrite.hit(ctx.auth.grant.id);
    if (!lim.allowed) throw refuse("rate_limited", `retry in ${lim.retryAfterSec}s`);
    const added = await p.service.add(ctx.user.id, { libraryId, feedUrl: a.feedUrl as string });
    p.service.follow(ctx.user.id, added.podcastId);
    ctx.audit("podcast.add", {
      details: { tool: "follow_podcast", libraryId, podcastId: added.podcastId, host: added.host },
    });
    return result("Added the show and followed it.", {
      podcastId: added.podcastId,
      followed: true,
      url: ctx.link(`/podcasts/${encodeURIComponent(added.podcastId)}`),
    });
  },
});

const refreshPodcast = defineTool({
  name: "refresh_podcast",
  title: "Check a podcast for new episodes",
  description:
    "Ask the server to fetch a podcast's feed now instead of waiting for its schedule. Only for shows the member added, or in libraries they administer (get_podcast says canRefresh). New episodes appear a little later.",
  scope: "library:write",
  kind: "write",
  openWorld: true,
  input: McpRefreshPodcastInput,
  output: Loose({ podcastId: z.string(), queued: z.literal(true) }),
  available: hasPodcasts,
  run(a, ctx) {
    const p = ctx.media().podcasts;
    if (!p) throw notFound("podcasts");
    const detail = p.queries.getPodcast(ctx.user.id, ctx.podcastScope(), a.podcastId);
    if (!detail) throw notFound("podcast");
    if (!detail.canManage) {
      throw refuse(
        "forbidden",
        "only the member who added this show or a library admin can refresh it; it refreshes on its own schedule",
      );
    }
    const lim = ctx.env.h.svc.rateLimiters.feedWrite.hit(ctx.auth.grant.id);
    if (!lim.allowed) throw refuse("rate_limited", `retry in ${lim.retryAfterSec}s`);
    // Only poll the feed: re-queueing failed copies is a storage write left to the app.
    p.service.refresh(a.podcastId, { retryFailed: false });
    ctx.audit("mcp.write", { details: { tool: "refresh_podcast", podcastId: a.podcastId } });
    return result("Refresh queued.", { podcastId: a.podcastId, queued: true });
  },
});

const unfollowPodcast = defineTool({
  name: "unfollow_podcast",
  title: "Unfollow a podcast",
  description: "Stop following a podcast. The show and its episodes stay in the library.",
  scope: "library:write",
  kind: "write",
  idempotent: true,
  input: McpUnfollowPodcastInput,
  output: Loose({ podcastId: z.string(), followed: z.literal(false) }),
  available: hasPodcasts,
  run(a, ctx) {
    const p = ctx.media().podcasts;
    if (!p?.queries.podcastRef(ctx.podcastScope().libraryIds, a.podcastId)) {
      throw notFound("podcast");
    }
    p.service.unfollow(ctx.user.id, a.podcastId);
    ctx.audit("mcp.write", { details: { tool: "unfollow_podcast", podcastId: a.podcastId } });
    return result("Unfollowed.", { podcastId: a.podcastId, followed: false });
  },
});

const markFinished = defineTool({
  name: "mark_finished",
  title: "Mark finished",
  description:
    "Mark an audiobook, a sermon or a podcast episode as finished (progress moves to the end). Ids come from books_in_progress, search or list_podcasts.",
  scope: "library:write",
  kind: "write",
  idempotent: true,
  input: McpMarkFinishedInput,
  output: Loose({ kind: z.string(), id: z.string(), finished: z.literal(true) }),
  available: hasMedia,
  run(a, ctx) {
    const m = ctx.media();
    const libs = ctx.env.h.svc.libraries.accessibleLibraryIds(ctx.user.id);
    let durationMs: number;
    if (a.kind === "book" || a.kind === "sermon") {
      const item = m.items.visibleItem(libs, a.id);
      // Books and sermons are separate sections: a sermon id is not a book, and the other way round.
      if (!item || m.sermons.isSermon(a.id) !== (a.kind === "sermon")) throw notFound(a.kind);
      durationMs = item.durationMs;
    } else {
      if (!m.podcasts?.queries.visibleEpisode(libs, a.id)) throw notFound("episode");
      const ep = m.podcasts.queries.getEpisode(ctx.user.id, ctx.podcastScope(), a.id);
      if (!ep) throw notFound("episode");
      durationMs = ep.durationMs ?? 0;
    }
    // Last write wins: stamp it after whatever the member's devices wrote last.
    const target = a.kind === "episode" ? "episode" : "book";
    const last = m.progress.getProgress(ctx.user.id, a.id, target)?.clientUpdatedAt ?? 0;
    const written = m.progress.writeProgress(
      ctx.user.id,
      a.id,
      {
        positionMs: durationMs,
        durationMs,
        isFinished: true,
        clientUpdatedAt: Math.max(m.now(), last + 1),
        deviceId: `mcp:${ctx.auth.grant.id}`,
        streamed: false,
      },
      a.kind === "episode" ? { targetType: "episode" } : undefined,
    );
    if (!written.applied) {
      throw refuse("conflict", "the member's progress changed just now; try again");
    }
    ctx.audit("mcp.write", { details: { tool: "mark_finished", kind: a.kind, targetId: a.id } });
    return result("Marked finished.", { kind: a.kind, id: a.id, finished: true });
  },
});

// ---------------------------------------------------------------------------------------------------
// requests
// ---------------------------------------------------------------------------------------------------

const searchAlbumToRequest = defineTool({
  name: "search_album_to_request",
  title: "Search albums to request",
  description: `Search for an album to request (through Lidarr and MusicBrainz). Each result has an mbid for request_album, whether it is already in the library and whether it is already requested.${UNTRUSTED}`,
  scope: "requests",
  kind: "read",
  openWorld: true,
  input: McpSearchAlbumToRequestInput,
  output: Loose({ results: z.array(Loose({ mbid: z.string() })) }),
  available: canRequest,
  async run(a, ctx) {
    const lim = ctx.env.h.svc.rateLimiters.discoverSearch.hit(`mcp-req:${ctx.user.id}`);
    if (!lim.allowed) throw refuse("rate_limited", `retry in ${lim.retryAfterSec}s`);
    const r = await ctx.lidarr().search(ctx.user, a.query);
    const f = withinBudget(
      r.results.map((x) => ({
        mbid: x.mbid,
        title: x.title,
        artist: x.artist,
        year: x.year,
        type: x.type,
        inLibrary: x.inLibrary !== null,
        libraryUrl: x.inLibrary
          ? ctx.link(`/music/albums/${encodeURIComponent(x.inLibrary)}`)
          : null,
        request: x.request,
      })),
    );
    return result(`${f.items.length} albums found.`, { results: f.items });
  },
});

const requestAlbum = defineTool({
  name: "request_album",
  title: "Request an album",
  description:
    "Request an album by mbid (from search_album_to_request). Same caps, approval rules and duplicate handling as the Requests page: it may wait for an administrator's approval.",
  scope: "requests",
  kind: "write",
  openWorld: true,
  input: McpRequestAlbumInput,
  output: Loose({ request: Loose({ id: z.string(), status: z.string() }), joined: z.boolean() }),
  available: canRequest,
  async run(a, ctx) {
    const s = ctx.lidarr();
    const { request, joined } = await s.create(ctx.user, a.mbid);
    ctx.audit("request.create", {
      details: {
        tool: "request_album",
        requestId: request.id,
        mbid: request.mbidReleaseGroup,
        ...(joined ? { joined: true } : { status: request.status }),
      },
    });
    return result(
      joined ? "Joined the existing request." : `Requested; status ${request.status}.`,
      { request: requestView(s.view(request, ctx.user)), joined },
    );
  },
});

const listMyRequests = defineTool({
  name: "list_my_requests",
  title: "My album requests",
  description: `The member's album requests (and ones they watch), newest first.${UNTRUSTED}`,
  scope: "requests",
  kind: "read",
  idempotent: true,
  input: McpListMyRequestsInput,
  output: Loose({ requests: z.array(Loose({ id: z.string() })), ...Page }),
  available: (env) => env.lidarr?.enabled === true,
  run(a, ctx) {
    const s = ctx.lidarr();
    const r = s.list(ctx.user, { mine: true, status: a.status, limit: a.limit, cursor: a.cursor });
    const f = withinBudget(r.requests.map((x) => requestView(s.view(x, ctx.user))));
    return result(`${f.items.length} requests.`, {
      requests: f.items,
      nextCursor: f.dropped > 0 ? null : r.nextCursor,
    });
  },
});

const cancelRequest = defineTool({
  name: "cancel_request",
  title: "Cancel an album request",
  description:
    "Cancel the member's own request while it waits for approval. Nothing already sent to Lidarr is removed.",
  scope: "requests",
  kind: "write",
  idempotent: true,
  input: McpCancelRequestInput,
  output: Loose({ request: Loose({ id: z.string(), status: z.string() }) }),
  available: (env) => env.lidarr?.enabled === true,
  run(a, ctx) {
    const s = ctx.lidarr();
    const r = s.cancel(ctx.user, a.requestId);
    ctx.audit("request.cancel", { details: { tool: "cancel_request", requestId: a.requestId } });
    return result("Cancelled.", { request: requestView(s.view(r, ctx.user)) });
  },
});

export const MEMBER_TOOLS: ToolDef[] = [
  whoami,
  search,
  getAlbum,
  getArtist,
  getGenre,
  browseMusic,
  listPlaylists,
  getPlaylist,
  listeningStats,
  recentlyPlayed,
  listLiked,
  suggestTracks,
  previewSmartPlaylist,
  booksInProgress,
  listPodcasts,
  getPodcast,
  getEpisode,
  listSermons,
  getSermon,
  createPlaylist,
  addToPlaylist,
  reorderPlaylist,
  removeFromPlaylist,
  deletePlaylist,
  renamePlaylist,
  setPlaylistCover,
  createSmartPlaylist,
  updateSmartPlaylist,
  freezeSmartPlaylist,
  saveSuggestions,
  likeTracks,
  unlikeTracks,
  followPodcast,
  unfollowPodcast,
  refreshPodcast,
  markFinished,
  searchAlbumToRequest,
  requestAlbum,
  listMyRequests,
  cancelRequest,
];
