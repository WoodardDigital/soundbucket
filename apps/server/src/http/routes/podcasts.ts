import {
  HideHomeEpisodesRequest,
  PodcastCreate,
  PodcastPatch,
  PreservedClearRequest,
} from "@soundbucket/api";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { ftsQuery } from "../../items/search.js";
import type { PodcastsApi } from "../../podcasts/index.js";
import { storageState } from "../../uploads/quota.js";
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
const flag = z
  .enum(["0", "1", "true", "false"])
  .optional()
  .transform((v) => v === "1" || v === "true");
const paging = {
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
};
const listQuery = z.object({
  library: z.string().min(1).max(100).optional(),
  followed: flag,
  q: z.string().max(200).optional(),
  ...paging,
});
const episodesQuery = z.object({
  sort: z.enum(["newest", "oldest"]).default("newest"),
  filter: z.enum(["all", "unplayed"]).default("all"),
  ...paging,
});
const searchQuery = z.object({
  q: z.string().max(200),
  limit: z.coerce.number().int().min(1).max(20).default(6),
});
const discoverQuery = z.object({
  q: z.string().trim().min(1).max(100),
  limit: z.coerce.number().int().min(1).max(25).default(15),
});
const removeQuery = z.object({ deletePreserved: z.enum(["0", "1"]).default("0") });

/** Podcasts: browse, search, discovery, follow and feed management (phase 4). */
export function podcastRoutes(
  app: HttpApp,
  h: HttpContext,
  m: MediaHttpDeps & { podcasts: PodcastsApi },
): void {
  const p = m.podcasts;
  const q = p.queries;

  /** Management writes are limited per user (20 a minute), so extra logins do not add allowance. */
  const feedLimit = (req: Parameters<typeof requireUser>[0]) => {
    const { user } = requireUser(req);
    const r = h.svc.rateLimiters.feedWrite.hit(user.id);
    if (!r.allowed) h.refuse(req, "feed_write", r.retryAfterSec);
  };

  /** The show, scoped to the caller (404 otherwise), and the caller must be able to manage it. */
  const managed = (req: Parameters<typeof requireUser>[0], id: string) => {
    const scope = podcastScope(h, req);
    const ref = q.podcastRef(scope.libraryIds, id);
    if (!ref) throw notFound("podcast");
    requireManager(req, ref);
    p.service.requireEnabled();
    feedLimit(req);
    return { ref, scope };
  };

  /** Library admins (and server admins) manage every feed; anyone else only the feeds they added. */
  const requireManager = (
    req: Parameters<typeof requireUser>[0],
    ref: { libraryId: string; addedBy: string | null },
  ) => {
    const { user } = requireUser(req);
    if (ref.addedBy !== null && ref.addedBy === user.id) return;
    app.authorizer.requireLibraryRole(req, ref.libraryId, "library_admin");
  };

  /** The show detail plus its YouTube block (null for an ordinary feed). */
  const withYoutube = <T extends { id: string; canManage: boolean } | null>(d: T) =>
    d === null ? d : { ...d, youtube: p.youtube.infoFor(d.id, d.canManage) };

  /** What this caller may do with storage: drives the add sheet ("Save episodes to storage"). */
  const capabilitiesFor = (user: ReturnType<typeof requireUser>["user"]) => {
    const enabled = p.env.cfg.enabled;
    const st = storageState(p.env.db, user);
    const reason = !enabled ? null : p.env.store.readOnly ? ("read_only" as const) : st.block;
    return {
      enabled,
      preserve: enabled && reason === null,
      preserveReason: reason,
      storage: st.unlimited ? null : { usedBytes: st.usedBytes, maxBytes: st.maxBytes },
      discovery: enabled && p.env.cfg.searchEnabled,
    };
  };

  app.get("/api/podcasts", async (req) => {
    const { user } = requireUser(req);
    const query = parse(listQuery, req.query);
    const scope = podcastScope(h, req, query.library);
    if (query.q !== undefined && ftsQuery(query.q) === null) {
      throw new HttpError(400, "invalid_request", "q: search text has no searchable characters");
    }
    const res = q.listPodcasts(user.id, scope, {
      followed: query.followed,
      q: query.q,
      limit: query.limit,
      offset: query.offset,
    });
    return { ...res, capabilities: capabilitiesFor(user) };
  });

  // Declared before /api/podcasts/:id (find-my-way prefers static segments anyway).
  app.get("/api/podcasts/search", async (req) => {
    const { user } = requireUser(req);
    const query = parse(searchQuery, req.query);
    const scope = podcastScope(h, req);
    const res = q.search(user.id, scope, query.q, query.limit);
    if (!res) {
      throw new HttpError(400, "invalid_request", "q: search text has no searchable characters");
    }
    return res;
  });

  app.get("/api/podcasts/discover", async (req) => {
    const { user } = requireUser(req);
    const query = parse(discoverQuery, req.query);
    const scope = podcastScope(h, req);
    if (scope.libraryIds.length === 0) throw notFound("library");
    p.service.requireEnabled();
    if (!p.env.cfg.searchEnabled) throw notFound("discovery");
    const r = h.svc.rateLimiters.discoverSearch.hit(user.id);
    if (!r.allowed) h.refuse(req, "discover_search", r.retryAfterSec);
    return p.discover.search(query.q, query.limit);
  });

  app.get<{ Params: { id: string } }>("/api/podcasts/:id", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const detail = q.getPodcast(user.id, podcastScope(h, req), id);
    if (!detail) throw notFound("podcast");
    return withYoutube(detail);
  });

  app.get<{ Params: { id: string } }>("/api/podcasts/:id/episodes", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const query = parse(episodesQuery, req.query);
    const res = q.listEpisodes(user.id, podcastScope(h, req), id, {
      sort: query.sort,
      filter: query.filter,
      limit: query.limit,
      offset: query.offset,
    });
    if (!res) throw notFound("podcast");
    return res;
  });

  app.post("/api/podcasts", async (req, reply) => {
    const { user } = requireUser(req);
    const body = parse(PodcastCreate, req.body);
    // Any user with access to the library may add a feed; storage rules are in the service.
    app.authorizer.requireLibraryRole(req, body.libraryId, "listener");
    if (body.storageMode === "preserve" || (body.backfill ?? 0) > 0 || body.source !== undefined) {
      requireDriveOwnerForWrites(h, user, body.libraryId);
    }
    p.service.requireEnabled();
    feedLimit(req);
    const added = await p.service.add(user.id, body);
    h.audit(req, {
      action: "podcast.add",
      details: {
        libraryId: body.libraryId,
        podcastId: added.podcastId,
        host: added.host,
        ...(body.source ? { youtube: body.source.kind } : {}),
      },
    });
    const detail = q.getPodcast(user.id, podcastScope(h, req), added.podcastId);
    return reply.code(201).send(withYoutube(detail));
  });

  app.patch<{ Params: { id: string } }>("/api/podcasts/:id", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const body = parse(PodcastPatch, req.body);
    const { ref, scope } = managed(req, id);
    if (
      body.storageMode !== undefined ||
      body.retention !== undefined ||
      body.keepVideo !== undefined ||
      body.backfill !== undefined
    ) {
      requireDriveOwnerForWrites(h, user, ref.libraryId);
    }
    const done = p.service.patch(id, body);
    h.audit(req, {
      action: "podcast.update",
      details: { libraryId: ref.libraryId, podcastId: id, host: done.host },
    });
    return withYoutube(q.getPodcast(user.id, scope, id));
  });

  app.delete<{ Params: { id: string } }>("/api/podcasts/:id", async (req, reply) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const query = parse(removeQuery, req.query);
    const scope = podcastScope(h, req);
    const ref = q.podcastRef(scope.libraryIds, id);
    if (!ref) return reply.code(204).send(); // deleting a missing id is a no-op
    requireManager(req, ref);
    if (query.deletePreserved === "1") requireDriveOwnerForWrites(h, user, ref.libraryId);
    p.service.requireEnabled();
    feedLimit(req);
    const out = await p.service.remove(id, query.deletePreserved === "1");
    h.audit(req, {
      action: "podcast.remove",
      details: {
        libraryId: ref.libraryId,
        podcastId: id,
        deletedPreserved: query.deletePreserved === "1",
        keptPreserved: out.kept,
      },
    });
    if (query.deletePreserved !== "1") reply.header("x-sb-preserved-kept", String(out.kept));
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>("/api/podcasts/:id/refresh", async (req, reply) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const { ref } = managed(req, id);
    // Re-queueing failed copies is a Drive write with the owner's connection: the owner's call. Anyone
    // else's refresh only polls the feed, as the schedule would.
    p.service.refresh(id, { retryFailed: isDriveOwnerOrBucket(h, user, ref.libraryId) });
    return reply.code(202).send({ queued: true });
  });

  // Queue what a GUID-churn refresh held back (additive; see docs/OPERATIONS.md).
  app.post<{ Params: { id: string } }>("/api/podcasts/:id/held/release", async (req) => {
    const id = parse(idParam, req.params.id);
    const body = parse(
      z.object({ limit: z.number().int().min(1).max(100_000).optional() }),
      req.body ?? {},
    );
    const { ref } = managed(req, id);
    requireDriveOwnerForWrites(h, requireUser(req).user, ref.libraryId);
    const queued = p.service.releaseHeld(id, body.limit);
    h.audit(req, {
      action: "podcast.update",
      details: { libraryId: ref.libraryId, podcastId: id, releasedHeld: queued },
    });
    return { queued, stillHeld: p.service.heldEpisodes(id) };
  });

  app.post<{ Params: { id: string } }>("/api/podcasts/:id/preserved/clear", async (req) => {
    const id = parse(idParam, req.params.id);
    const body = parse(PreservedClearRequest, req.body);
    const { ref } = managed(req, id);
    requireDriveOwnerForWrites(h, requireUser(req).user, ref.libraryId);
    const expired = p.service.clearPreserved(id, body.includePinned ?? false);
    h.audit(req, {
      action: "podcast.update",
      details: { libraryId: ref.libraryId, podcastId: id, cleared: expired },
    });
    return { expired };
  });

  app.put<{ Params: { id: string } }>("/api/podcasts/:id/follow", async (req, reply) => {
    const { user, session } = requireUser(req);
    const id = parse(idParam, req.params.id);
    if (!q.podcastRef(podcastScope(h, req).libraryIds, id)) throw notFound("podcast");
    const r = h.svc.rateLimiters.progressWrite.hit(session.id);
    if (!r.allowed) h.refuse(req, "progress_write", r.retryAfterSec);
    p.service.follow(user.id, id);
    return reply.code(204).send();
  });

  app.delete<{ Params: { id: string } }>("/api/podcasts/:id/follow", async (req, reply) => {
    const { user, session } = requireUser(req);
    const id = parse(idParam, req.params.id);
    if (!q.podcastRef(podcastScope(h, req).libraryIds, id)) throw notFound("podcast");
    const r = h.svc.rateLimiters.progressWrite.hit(session.id);
    if (!r.allowed) h.refuse(req, "progress_write", r.retryAfterSec);
    p.service.unfollow(user.id, id);
    return reply.code(204).send();
  });

  /** Remove episodes from Home without marking them played. Unknown or out-of-scope ids are ignored. */
  app.post("/api/home/hidden-episodes", async (req, reply) => {
    const { user, session } = requireUser(req);
    const body = parse(HideHomeEpisodesRequest, req.body);
    const r = h.svc.rateLimiters.progressWrite.hit(session.id);
    if (!r.allowed) h.refuse(req, "progress_write", r.retryAfterSec);
    const ids = [
      ...q.visibleEpisodeIds(podcastScope(h, req).libraryIds, [...new Set(body.episodeIds)]),
    ];
    if (ids.length > 0) p.service.hideFromHome(user.id, ids);
    return reply.code(204).send();
  });

  app.delete<{ Params: { episodeId: string } }>(
    "/api/home/hidden-episodes/:episodeId",
    async (req, reply) => {
      const { user, session } = requireUser(req);
      const id = parse(idParam, req.params.episodeId);
      const r = h.svc.rateLimiters.progressWrite.hit(session.id);
      if (!r.allowed) h.refuse(req, "progress_write", r.retryAfterSec);
      p.service.unhideFromHome(user.id, id);
      return reply.code(204).send();
    },
  );
}
