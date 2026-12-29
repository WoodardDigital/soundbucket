import {
  PlaylistAddTracks,
  PlaylistCreate,
  PlaylistOrder,
  PlaylistPatch,
  PlaylistsSystemQuery,
  PlayPut,
  SmartPreviewRequest,
} from "@soundbucket/api";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { PlaylistError } from "../../music/playlists.js";
import { PlayInputError } from "../../music/plays.js";
import { MusicError } from "../../music/rng.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import { type MediaHttpDeps, musicScope } from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(100);

/** Service errors become API errors. */
const asHttp = (err: unknown): unknown =>
  err instanceof PlaylistError || err instanceof PlayInputError || err instanceof MusicError
    ? new HttpError(err.status, err.code, err.message)
    : err;

/** Playlists (private to their owner) and play history. Writes use the per-session write limiter. */
export function playlistRoutes(app: HttpApp, h: HttpContext, m: MediaHttpDeps): void {
  const { svc } = h;
  const writeLimit = (req: Parameters<typeof requireUser>[0]) => {
    const { session } = requireUser(req);
    const r = svc.rateLimiters.progressWrite.hit(session.id);
    if (!r.allowed) h.refuse(req, "progress_write", r.retryAfterSec);
  };
  const guard = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      throw asHttp(err);
    }
  };

  app.get("/api/playlists", async (req) => {
    const { user } = requireUser(req);
    const q = parse(PlaylistsSystemQuery, req.query);
    const scope = musicScope(app, h, req);
    const playlists = m.playlists.list(user.id, scope, q.trackId);
    // Liked Songs is a system list, not a row: it only appears when asked for (`?system=1`).
    if (q.system === "1") playlists.unshift(m.likes.summary(user.id, scope));
    return { playlists };
  });

  // Registered before `/api/playlists/:id/*`; static segments win in the router anyway.
  app.post("/api/playlists/preview", async (req) => {
    const { user } = requireUser(req);
    writeLimit(req);
    const body = parse(SmartPreviewRequest, req.body);
    return guard(() => m.playlists.preview(user.id, musicScope(app, h, req), body.rules));
  });

  app.post<{ Params: { id: string } }>("/api/playlists/:id/freeze", async (req, reply) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    writeLimit(req);
    const p = guard(() => m.playlists.freeze(user.id, musicScope(app, h, req), id));
    if (!p) throw notFound("playlist");
    return reply.code(201).send(p);
  });

  app.post<{ Params: { id: string } }>("/api/playlists/:id/reshuffle", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    writeLimit(req);
    const p = guard(() => m.playlists.reshuffle(user.id, musicScope(app, h, req), id));
    if (!p) throw notFound("playlist");
    return p;
  });

  app.post("/api/playlists", async (req, reply) => {
    const { user } = requireUser(req);
    writeLimit(req);
    const body = parse(PlaylistCreate, req.body);
    const created = guard(() => m.playlists.create(user.id, musicScope(app, h, req), body));
    return reply.code(201).send(created);
  });

  app.get<{ Params: { id: string } }>("/api/playlists/:id", async (req) => {
    const { user } = requireUser(req);
    const p = m.playlists.get(user.id, musicScope(app, h, req), parse(idParam, req.params.id));
    if (!p) throw notFound("playlist");
    return p;
  });

  // Tag play: the owner switches it; any member may read once it is on (the owner always can).
  app.get<{ Params: { id: string } }>("/api/playlists/:id/tag-play", async (req) => {
    const { user } = requireUser(req);
    const r = m.playlists.tagTracks(
      user.id,
      musicScope(app, h, req),
      parse(idParam, req.params.id),
    );
    if (!r) throw notFound("playlist");
    return r;
  });

  for (const [method, on] of [
    ["put", true],
    ["delete", false],
  ] as const) {
    app[method]<{ Params: { id: string } }>("/api/playlists/:id/tag-play", async (req, reply) => {
      const { user } = requireUser(req);
      const id = parse(idParam, req.params.id);
      writeLimit(req);
      if (!m.playlists.setTagPlay(user.id, id, on)) throw notFound("playlist");
      return reply.code(204).send();
    });
  }

  app.patch<{ Params: { id: string } }>("/api/playlists/:id", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    writeLimit(req);
    const body = parse(PlaylistPatch, req.body);
    const p = guard(() => m.playlists.update(user.id, musicScope(app, h, req), id, body));
    if (!p) throw notFound("playlist");
    return p;
  });

  app.delete<{ Params: { id: string } }>("/api/playlists/:id", async (req, reply) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    writeLimit(req);
    m.playlists.delete(user.id, id);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>("/api/playlists/:id/tracks", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    writeLimit(req);
    const body = parse(PlaylistAddTracks, req.body);
    const r = guard(() => m.playlists.addTracks(user.id, musicScope(app, h, req), id, body));
    if (!r) throw notFound("playlist");
    return r;
  });

  app.delete<{ Params: { id: string; trackId: string } }>(
    "/api/playlists/:id/tracks/:trackId",
    async (req, reply) => {
      const { user } = requireUser(req);
      const id = parse(idParam, req.params.id);
      const trackId = parse(idParam, req.params.trackId);
      writeLimit(req);
      if (!guard(() => m.playlists.removeTrack(user.id, id, trackId))) throw notFound("playlist");
      return reply.code(204).send();
    },
  );

  app.put<{ Params: { id: string } }>("/api/playlists/:id/order", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    writeLimit(req);
    const body = parse(PlaylistOrder, req.body);
    const p = guard(() => m.playlists.reorder(user.id, musicScope(app, h, req), id, body.trackIds));
    if (!p) throw notFound("playlist");
    return p;
  });

  app.post("/api/plays", async (req) => {
    const { user } = requireUser(req);
    writeLimit(req);
    const body = parse(PlayPut, req.body);
    return guard(() => m.plays.record(user.id, musicScope(app, h, req), body));
  });
}
