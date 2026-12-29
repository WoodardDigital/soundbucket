import {
  AlbumsQuery,
  ArtistsQuery,
  GenreDetailQuery,
  GenresQuery,
  TrackStreamsRequest,
  TracksQuery,
} from "@soundbucket/api";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { ftsQuery } from "../../items/search.js";
import { normName } from "../../scan/music-names.js";
import { isProxied, requirePresign } from "../../storage/storage.js";
import type { HttpContext } from "../context.js";
import { serveDownload } from "../download.js";
import { HttpError, notFound, parse } from "../errors.js";
import { forViewer, type MediaHttpDeps, musicScope, storeForLibraryId } from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(100);
const searchQuery = z.object({
  q: z.string().max(200).default(""),
  limit: z.coerce.number().int().min(1).max(20).default(6),
});

const badSearch = () =>
  new HttpError(400, "invalid_request", "q: search text has no searchable characters");

/** Albums, artists, tracks, music search, track streaming and download. */
export function musicRoutes(app: HttpApp, h: HttpContext, m: MediaHttpDeps): void {
  app.get("/api/albums", async (req) => {
    requireUser(req);
    const q = parse(AlbumsQuery, req.query);
    const scope = musicScope(app, h, req, q.library);
    if (q.q !== undefined && ftsQuery(q.q) === null) throw badSearch();
    return m.music.listAlbums(scope, q);
  });

  app.get<{ Params: { id: string } }>("/api/albums/:id", async (req) => {
    requireUser(req);
    const detail = m.music.getAlbum(musicScope(app, h, req), parse(idParam, req.params.id));
    if (!detail) throw notFound("album");
    return detail;
  });

  app.get("/api/artists", async (req) => {
    requireUser(req);
    const q = parse(ArtistsQuery, req.query);
    const scope = musicScope(app, h, req, q.library);
    if (q.q !== undefined && ftsQuery(q.q) === null) throw badSearch();
    return m.music.listArtists(scope, q);
  });

  app.get<{ Params: { id: string } }>("/api/artists/:id", async (req) => {
    requireUser(req);
    const detail = m.music.getArtist(musicScope(app, h, req), parse(idParam, req.params.id));
    if (!detail) throw notFound("artist");
    return detail;
  });

  app.get("/api/music/genres", async (req) => {
    requireUser(req);
    const q = parse(GenresQuery, req.query);
    return { genres: m.music.listGenres(musicScope(app, h, req, q.library)) };
  });

  app.get<{ Params: { id: string } }>("/api/music/genres/:id", async (req) => {
    requireUser(req);
    const q = parse(GenreDetailQuery, req.query);
    const detail = m.music.getGenre(musicScope(app, h, req), parse(idParam, req.params.id), q);
    if (!detail) throw notFound("genre");
    return detail;
  });

  // Play all / add all: at most GENRE_TRACK_IDS_MAX ids; `total` says when the genre is bigger.
  app.get<{ Params: { id: string } }>("/api/music/genres/:id/track-ids", async (req) => {
    requireUser(req);
    const ids = m.music.genreTrackIds(musicScope(app, h, req), parse(idParam, req.params.id));
    if (!ids) throw notFound("genre");
    return ids;
  });

  app.get("/api/tracks", async (req) => {
    requireUser(req);
    const q = parse(TracksQuery, req.query);
    const scope = musicScope(app, h, req, q.library);
    if (q.q !== undefined && ftsQuery(q.q) === null) throw badSearch();
    return m.music.listTracks(scope, q);
  });

  // One song, in the shape of a Songs list row (a tag or a link that names a song needs it without paging the list).
  app.get<{ Params: { id: string } }>("/api/tracks/:id", async (req) => {
    requireUser(req);
    const track = m.music.getTrack(musicScope(app, h, req), parse(idParam, req.params.id));
    if (!track) throw notFound("track");
    return track;
  });

  app.get("/api/music/search", async (req) => {
    const { user } = requireUser(req);
    const q = parse(searchQuery, req.query);
    if (ftsQuery(q.q) === null) throw badSearch();
    const scope = musicScope(app, h, req);
    const page = { q: q.q, limit: q.limit, offset: 0 };
    // Genre names are few, so a plain substring match is enough (no search-index rows needed).
    const needle = normName(q.q).replace(/[%_\\]/g, "");
    return {
      genres: needle ? m.music.searchGenres(scope, needle, q.limit) : [],
      albums: m.music.listAlbums(scope, page).albums,
      artists: m.music.listArtists(scope, page).artists,
      tracks: m.music.listTracks(scope, page).tracks,
      playlists: m.playlists.search(user.id, scope, q.q, q.limit),
    };
  });

  // Direct play: one presigned GET URL, a local computation. `can_download` is not required.
  app.get<{ Params: { id: string } }>("/api/tracks/:id/stream", async (req) => {
    requireUser(req);
    const id = parse(idParam, req.params.id);
    const scope = musicScope(app, h, req);
    const track = m.music.trackFile(scope.libraryIds, id);
    if (!track) throw notFound("track");
    app.authorizer.requireLibraryRole(req, track.libraryId, "listener");
    const ttl = m.config.stream.urlTtlSeconds;
    const store = storeForLibraryId(h, m, track.libraryId);
    let url: string;
    if (isProxied(store)) {
      try {
        store.assertPlayable?.();
      } catch (err) {
        throw forViewer(err, h, requireUser(req).user, track.libraryId);
      }
      url = `/api/media/tracks/${encodeURIComponent(id)}`;
    } else {
      url = await requirePresign(store).presignGet(track.key, ttl);
    }
    m.metrics.streamUrlsIssued.inc();
    return { expiresAt: m.now() + ttl * 1000, url, mime: track.mime, durationMs: track.durationMs };
  });

  // The player's batch call: the current and the next tracks in one round trip.
  app.post("/api/tracks/streams", async (req) => {
    const { user } = requireUser(req);
    const body = parse(TrackStreamsRequest, req.body);
    const scope = musicScope(app, h, req);
    const ttl = m.config.stream.urlTtlSeconds;
    const tracks: { trackId: string; url: string; mime: string; durationMs: number }[] = [];
    const unavailable: string[] = [];
    for (const id of body.trackIds) {
      const track = m.music.trackFile(scope.libraryIds, id);
      if (!track || !h.svc.libraries.hasRole(user.id, track.libraryId, "listener")) {
        unavailable.push(id);
        continue;
      }
      try {
        const store = storeForLibraryId(h, m, track.libraryId);
        let url: string;
        if (isProxied(store)) {
          store.assertPlayable?.();
          url = `/api/media/tracks/${encodeURIComponent(id)}`;
        } else {
          url = await requirePresign(store).presignGet(track.key, ttl);
        }
        tracks.push({
          trackId: id,
          url,
          mime: track.mime,
          durationMs: track.durationMs,
        });
      } catch {
        unavailable.push(id);
      }
    }
    m.metrics.streamUrlsIssued.inc(tracks.length);
    return { expiresAt: m.now() + ttl * 1000, tracks, unavailable };
  });

  // Proxied playback of one track (Drive): inline, Range, no `can_download` needed.
  app.get<{ Params: { id: string } }>("/api/media/tracks/:id", async (req, reply) => {
    requireUser(req);
    const id = parse(idParam, req.params.id);
    const track = m.music.trackFile(musicScope(app, h, req).libraryIds, id);
    if (!track || !isProxied(storeForLibraryId(h, m, track.libraryId))) throw notFound("track");
    return serveDownload(
      app,
      h,
      m,
      req,
      reply,
      track,
      { track: id },
      {
        requireDownload: false,
        inline: true,
        source: "stream_proxied",
      },
    );
  });

  app.get<{ Params: { id: string }; Querystring: { bg?: string } }>(
    "/api/tracks/:id/download",
    async (req, reply) => {
      requireUser(req);
      const id = parse(idParam, req.params.id);
      const track = m.music.trackFile(musicScope(app, h, req).libraryIds, id);
      if (!track) throw notFound("track");
      return serveDownload(app, h, m, req, reply, track, { track: id });
    },
  );
}
