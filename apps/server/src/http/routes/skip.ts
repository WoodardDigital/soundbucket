import { SegmentFlagPut, SkipPrefsPut } from "@soundbucket/api";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import type { PodcastsApi } from "../../podcasts/index.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import { type MediaHttpDeps, podcastScope } from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(100);

/** Skip segments, member modes, flags and the admin review list (YOUTUBE-ADSKIP-SPEC Stage 1). */
export function skipRoutes(
  app: HttpApp,
  h: HttpContext,
  m: MediaHttpDeps & { podcasts: PodcastsApi },
): void {
  const p = m.podcasts;
  const q = p.queries;
  const skip = p.skip;

  const visibleShow = (req: Parameters<typeof podcastScope>[1], showId: string): void => {
    const scope = podcastScope(h, req);
    if (!q.coverHash(scope.libraryIds, showId).found) throw notFound("show");
  };

  app.get<{ Params: { id: string } }>("/api/episodes/:id/segments", async (req, reply) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const row = q.playbackRow(podcastScope(h, req).libraryIds, id);
    if (!row) throw notFound("episode");
    // Ranges only fit the copy we hold: a streamed-from-publisher episode has none (hard rule 2).
    const view = skip.segmentsFor(user.id, id, row.podcastId, row.copy !== null);
    reply.header("etag", view.etag);
    const inm = req.headers["if-none-match"];
    if (inm?.split(",").some((t) => t.trim().replace(/^W\//, "") === view.etag)) {
      return reply.code(304).send();
    }
    return { fileId: view.fileId, durationMs: view.durationMs, segments: view.segments };
  });

  app.get("/api/skip-prefs", async (req) => skip.prefs(requireUser(req).user.id));

  app.put("/api/skip-prefs/default", async (req) => {
    const { user } = requireUser(req);
    skip.setPrefs(user.id, "default", parse(SkipPrefsPut, req.body));
    return skip.prefs(user.id);
  });

  app.put<{ Params: { itemId: string } }>("/api/skip-prefs/shows/:itemId", async (req) => {
    const { user } = requireUser(req);
    const itemId = parse(idParam, req.params.itemId);
    visibleShow(req, itemId);
    skip.setPrefs(user.id, itemId, parse(SkipPrefsPut, req.body));
    return skip.prefs(user.id);
  });

  app.delete<{ Params: { itemId: string } }>("/api/skip-prefs/shows/:itemId", async (req) => {
    const { user } = requireUser(req);
    const itemId = parse(idParam, req.params.itemId);
    // No visibility check: a member may always drop their own override, even for a show they lost.
    skip.clearShowPrefs(user.id, itemId);
    return skip.prefs(user.id);
  });

  /** The segment must be active, on its episode's current file, and the episode visible. */
  const segmentEpisode = (req: Parameters<typeof podcastScope>[1], segmentId: string): string => {
    const episodeId = skip.episodeOfSegment(segmentId);
    if (!episodeId || !q.playbackRow(podcastScope(h, req).libraryIds, episodeId)) {
      throw notFound("segment");
    }
    return episodeId;
  };

  app.post<{ Params: { id: string } }>("/api/segments/:id/flag", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const body = parse(SegmentFlagPut, req.body);
    if (body.kind === "off" && body.reason !== undefined) {
      throw new HttpError(400, "invalid_request", "reason is only for a report");
    }
    segmentEpisode(req, id);
    const { suppressed } = skip.flag(user.id, id, body.kind, body.reason);
    return { segmentId: id, kind: body.kind, suppressed };
  });

  app.delete<{ Params: { id: string } }>("/api/segments/:id/flag", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    // A segment suppressed for everyone is already hidden; undoing a personal off is still harmless.
    skip.unflagOff(user.id, id);
    return { segmentId: id, kind: "off" as const, suppressed: false };
  });

  // --- admin (the session hook already limits /api/admin/* to server admins) -----------------

  app.get("/api/admin/segments/reported", async () => ({ segments: skip.reported() }));

  app.post<{ Params: { id: string } }>("/api/admin/segments/:id/restore", async (req) => {
    const id = parse(idParam, req.params.id);
    if (!skip.restore(id)) throw notFound("segment");
    h.audit(req, { action: "segment.restore", details: { segmentId: id } });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/admin/segments/:id", async (req) => {
    const id = parse(idParam, req.params.id);
    if (!skip.remove(id)) throw notFound("segment");
    h.audit(req, { action: "segment.delete", details: { segmentId: id } });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/api/admin/episodes/:id/segments/refresh", async (req) => {
    const id = parse(idParam, req.params.id);
    if (!p.sponsorblock.refreshEpisode(id)) {
      throw new HttpError(409, "not_youtube", "this episode has no YouTube video to look up");
    }
    p.youtube.resetSegmentCheck(id); // due again at once, not at the end of its old TTL
    h.audit(req, { action: "segment.refresh", details: { episodeId: id } });
    return { ok: true };
  });
}
