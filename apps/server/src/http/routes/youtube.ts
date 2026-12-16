import {
  YoutubeCookiesPut,
  YoutubeResolveRequest,
  YoutubeSettingsPut,
  YoutubeSourceOptionsPatch,
  YoutubeWorkerCreate,
  YoutubeWorkerRename,
} from "@soundbucket/api";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { items } from "../../db/schema.js";
import type { PodcastsApi } from "../../podcasts/index.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import {
  isDriveOwnerOrBucket,
  type MediaHttpDeps,
  podcastScope,
  requireDriveOwnerForWrites,
} from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(100);
const resolveQuery = z.object({ library: z.string().min(1).max(100).optional() });

/** YouTube sources (YOUTUBE-ADSKIP-SPEC 9.10, Stage 2): member add flow and the admin views. */
export function youtubeRoutes(
  app: HttpApp,
  h: HttpContext,
  m: MediaHttpDeps & { podcasts: PodcastsApi },
): void {
  const p = m.podcasts;
  const yt = p.youtube;

  const limit = (req: Parameters<typeof requireUser>[0]) => {
    const { session } = requireUser(req);
    const r = h.svc.rateLimiters.feedWrite.hit(session.id);
    if (!r.allowed) h.refuse(req, "feed_write", r.retryAfterSec);
  };

  // --- member ---------------------------------------------------------------------------------

  /** Only whether the option exists, so the add-podcast flow shows or hides "YouTube channel or playlist". */
  app.get("/api/youtube/config", async (req) => {
    requireUser(req);
    return { enabled: yt.isEnabled() };
  });

  /** Names a typed channel, handle or playlist. Never starts a download. */
  app.post("/api/youtube/resolve", async (req) => {
    const { user } = requireUser(req);
    const body = parse(YoutubeResolveRequest, req.body);
    const query = parse(resolveQuery, req.query);
    // `?library=` is optional (the clients do not send it). With it: that library, which must be
    // reachable (404 otherwise). Without it: every podcast library where the member may add a source,
    // i.e. any they can reach except a Google Drive library they do not own (`POST /api/podcasts`
    // refuses those with `drive_owner_only`).
    const scope = podcastScope(h, req, query.library);
    const addable = scope.libraryIds.filter(
      (libId) => query.library !== undefined || isDriveOwnerOrBucket(h, user, libId),
    );
    if (addable.length === 0) throw notFound("library");
    p.service.requireEnabled();
    yt.requireEnabled();
    const lim = h.svc.rateLimiters.youtubeResolve.hit(user.id);
    if (!lim.allowed) h.refuse(req, "youtube_resolve", lim.retryAfterSec);
    const r = await yt.resolve(body.input);
    let existing: string | undefined;
    for (const libId of addable) {
      const row = p.env.db
        .select({ id: items.id })
        .from(items)
        .where(and(eq(items.libraryId, libId), eq(items.sourceKey, `yt:${r.kind}:${r.id}`)))
        .get();
      if (row) {
        existing = row.id;
        break;
      }
    }
    return {
      kind: r.kind,
      id: r.id,
      displayName: r.title,
      cover: null,
      handle: r.handle,
      alreadyAdded: existing !== undefined,
      ...(existing ? { podcastId: existing } : {}),
    };
  });

  app.patch<{ Params: { id: string } }>("/api/podcasts/:id/youtube", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const body = parse(YoutubeSourceOptionsPatch, req.body);
    const scope = podcastScope(h, req);
    const ref = p.queries.podcastRef(scope.libraryIds, id);
    if (!ref || !yt.isYoutubeShow(id)) throw notFound("podcast");
    if (!(ref.addedBy !== null && ref.addedBy === user.id)) {
      app.authorizer.requireLibraryRole(req, ref.libraryId, "library_admin");
    }
    p.service.requireEnabled();
    yt.requireEnabled();
    limit(req);
    requireDriveOwnerForWrites(h, user, ref.libraryId);
    yt.patchOptions(id, body);
    h.audit(req, {
      action: "podcast.update",
      details: { libraryId: ref.libraryId, podcastId: id, youtube: true },
    });
    p.preserve.kick();
    return yt.infoFor(id, true);
  });

  // --- admin (the session hook limits /api/admin/* to server admins) ---------------------------

  app.get("/api/admin/youtube/status", async () => yt.status());

  app.put("/api/admin/youtube/settings", async (req) => {
    const { user } = requireUser(req);
    const body = parse(YoutubeSettingsPut, req.body);
    const done = yt.putSettings(user.id, body);
    if (done.changed.includes("enabled")) {
      h.audit(req, {
        action: done.enabled ? "youtube.enabled" : "youtube.disabled",
        details: { backend: done.backend },
      });
    }
    if (done.changed.some((c) => c !== "enabled")) {
      h.audit(req, {
        action: "youtube.settings",
        details: { backend: done.backend, changed: done.changed },
      });
    }
    return yt.status();
  });

  // The cookies are sealed on arrival and never returned; the audit row names the action only.
  app.put("/api/admin/youtube/cookies", async (req) => {
    const body = parse(YoutubeCookiesPut, req.body);
    yt.setCookies(body.cookies);
    h.audit(req, { action: "youtube.cookies", details: { action: "set" } });
    return { ok: true };
  });

  app.delete("/api/admin/youtube/cookies", async (req) => {
    yt.clearCookies();
    h.audit(req, { action: "youtube.cookies", details: { action: "clear" } });
    return { ok: true };
  });

  app.post("/api/admin/youtube/ytdlp/update", async (req) => {
    const outcome = await yt.update();
    h.audit(req, { action: "youtube.ytdlp_update", details: { outcome } });
    return { outcome };
  });

  app.post("/api/admin/youtube/ytdlp/rollback", async (req) => {
    const outcome = await yt.rollback();
    if (outcome === "failed") {
      throw new HttpError(409, "nothing_to_roll_back", "There is no previous yt-dlp version.");
    }
    h.audit(req, { action: "youtube.ytdlp_update", details: { outcome } });
    return { outcome };
  });

  app.post("/api/admin/youtube/unblock", async (req) => {
    yt.unblock();
    h.audit(req, { action: "youtube.unblock", details: {} });
    return { ok: true };
  });

  // --- fetch workers (tokens are shown once, at creation or rotation, and never stored) ------------

  const workerId = (req: { params: unknown }) => parse(idParam, (req.params as { id: string }).id);

  app.get("/api/admin/youtube/workers", async () => ({
    workers: yt.workers.list({ includeRevoked: true }),
  }));

  app.post("/api/admin/youtube/workers", async (req, reply) => {
    const { user } = requireUser(req);
    const body = parse(YoutubeWorkerCreate, req.body);
    const made = yt.workers.create(user.id, body.label);
    h.audit(req, { action: "youtube.worker_create", details: { workerId: made.worker.id } });
    return reply.code(201).send(made);
  });

  app.patch<{ Params: { id: string } }>("/api/admin/youtube/workers/:id", async (req) => {
    const body = parse(YoutubeWorkerRename, req.body);
    const w = yt.workers.rename(workerId(req), body.label);
    if (!w) throw notFound("worker");
    h.audit(req, { action: "youtube.worker_rename", details: { workerId: w.id } });
    return w;
  });

  app.delete<{ Params: { id: string } }>("/api/admin/youtube/workers/:id", async (req, reply) => {
    const id = workerId(req);
    if (!(await yt.workers.revoke(id))) throw notFound("worker");
    h.audit(req, { action: "youtube.worker_revoke", details: { workerId: id } });
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>(
    "/api/admin/youtube/workers/:id/rotate",
    async (req, reply) => {
      const { user } = requireUser(req);
      const id = workerId(req);
      const made = await yt.workers.rotate(user.id, id);
      if (!made) throw notFound("worker");
      h.audit(req, {
        action: "youtube.worker_rotate",
        details: { workerId: id, newWorkerId: made.worker.id },
      });
      return reply.code(201).send(made);
    },
  );
}
