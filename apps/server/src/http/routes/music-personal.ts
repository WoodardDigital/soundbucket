import { LikesBulk, LikesQuery, RadioRequest } from "@soundbucket/api";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { MusicError } from "../../music/rng.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import { type MediaHttpDeps, musicScope } from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(100);

const guard = <T>(fn: () => T): T => {
  try {
    return fn();
  } catch (err) {
    throw err instanceof MusicError ? new HttpError(err.status, err.code, err.message) : err;
  }
};

/**
 * Phase 8, private to the signed-in member: likes, the music home rows and radio. Every list is
 * built in SQL from the member's scope (`musicScope`) and track visibility.
 */
export function personalMusicRoutes(app: HttpApp, h: HttpContext, m: MediaHttpDeps): void {
  const { svc } = h;
  const writeLimit = (req: Parameters<typeof requireUser>[0]) => {
    const { session } = requireUser(req);
    const r = svc.rateLimiters.progressWrite.hit(session.id);
    if (!r.allowed) h.refuse(req, "progress_write", r.retryAfterSec);
  };

  app.put<{ Params: { id: string } }>("/api/tracks/:id/like", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    writeLimit(req);
    const r = guard(() => m.likes.like(user.id, musicScope(app, h, req), id));
    if (!r) throw notFound("track");
    return { liked: true, likedAt: r.likedAt };
  });

  // No scope check: a member can always clean up a like on a track they can no longer reach.
  app.delete<{ Params: { id: string } }>("/api/tracks/:id/like", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    writeLimit(req);
    m.likes.unlike(user.id, id);
    return { liked: false };
  });

  app.post("/api/likes", async (req) => {
    const { user } = requireUser(req);
    writeLimit(req);
    const body = parse(LikesBulk, req.body);
    return guard(() => m.likes.bulk(user.id, musicScope(app, h, req), body.trackIds, body.liked));
  });

  app.get("/api/likes", async (req) => {
    const { user } = requireUser(req);
    const q = parse(LikesQuery, req.query);
    return m.likes.list(user.id, musicScope(app, h, req), q);
  });

  app.get("/api/likes/ids", async (req) => {
    const { user } = requireUser(req);
    return m.likes.ids(user.id, musicScope(app, h, req));
  });

  app.get("/api/music/home", async (req) => {
    const { user } = requireUser(req);
    return m.home.get(user.id, musicScope(app, h, req));
  });

  app.post("/api/music/radio", async (req) => {
    const { user } = requireUser(req);
    const r = svc.rateLimiters.radio.hit(user.id);
    if (!r.allowed) h.refuse(req, "radio", r.retryAfterSec);
    const body = parse(RadioRequest, req.body);
    return guard(() => m.radio.next(user.id, musicScope(app, h, req), body));
  });
}
