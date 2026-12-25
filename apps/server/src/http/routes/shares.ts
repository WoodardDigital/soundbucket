import {
  AdminSharesQuery,
  type AdminSharesResponse,
  ShareCacheClear,
  type ShareCacheClearResponse,
  type ShareCacheSummary,
  ShareCreate,
  type ShareOut,
  type SharesResponse,
  type TrackSummary,
} from "@soundbucket/api";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { planBookRange, validateRange } from "../../shares/range.js";
import type { PlaylistShareTrack, SharesApi } from "../../shares/service.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import { accessibleIds, type MediaHttpDeps, musicScope, podcastScope } from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(100);

/** A host name (or host:port, or bracketed IPv6) that is safe to put into a link and a page. */
const HOST = /^[A-Za-z0-9.-]{1,253}(?::\d{1,5})?$|^\[[0-9A-Fa-f:.]{2,45}\](?::\d{1,5})?$/;

/**
 * The origin links are built on: `SB_PUBLIC_URL`, else the request's own origin (what the member's
 * browser or app used to reach this server), else nothing (a relative link).
 */
export function shareBase(h: HttpContext, req: FastifyRequest): string {
  if (h.config.publicUrl) return h.config.publicUrl.replace(/\/+$/, "");
  const host = req.host;
  if (!host || !HOST.test(host)) return "";
  return `${req.protocol}://${host}`;
}

/** Resolves a member's playlist (`liked` is Liked Songs) to the songs a link can carry. */
function playlistTracks(
  app: HttpApp,
  h: HttpContext,
  m: MediaHttpDeps,
  req: FastifyRequest,
  userId: string,
  id: string,
  maxTracks: number,
): { name: string; tracks: PlaylistShareTrack[] } {
  const tooLong = () =>
    new HttpError(
      400,
      "playlist_too_long",
      `this playlist has more than ${maxTracks} songs, which is the most that can be shared`,
      {},
      { maxTracks },
    );
  const scope = musicScope(app, h, req);
  let name: string;
  let songs: TrackSummary[];
  if (id === "liked") {
    // One more than the cap is enough to know it is too long.
    const r = m.likes.list(userId, scope, { limit: maxTracks + 1, offset: 0 });
    if (r.total > maxTracks) throw tooLong();
    name = "Liked Songs";
    songs = r.tracks;
  } else {
    const p = m.playlists.get(userId, scope, id);
    if (!p) throw notFound("playlist");
    name = p.name;
    songs = p.tracks;
  }
  // The same rule as sharing a single song: the member must still be a listener of its library.
  const allowed = new Map<string, boolean>();
  const can = (libraryId: string) => {
    let ok = allowed.get(libraryId);
    if (ok === undefined) {
      ok = h.svc.libraries.hasRole(userId, libraryId, "listener");
      allowed.set(libraryId, ok);
    }
    return ok;
  };
  const tracks = songs
    .filter((t) => t.durationMs > 0 && can(t.libraryId))
    .map((t) => ({
      trackId: t.id,
      libraryId: t.libraryId,
      title: t.title,
      subtitle: t.artists.length > 0 ? t.artists.map((a) => a.name).join(", ") : null,
      durationMs: t.durationMs,
    }));
  if (tracks.length > maxTracks) throw tooLong();
  if (tracks.length === 0) {
    throw new HttpError(
      400,
      "empty_playlist",
      "there is nothing in this playlist that can be shared",
    );
  }
  return { name, tracks };
}

/** Member API of snippet sharing, plus the admin list. The public `/s/...` routes are in shares-public. */
export function shareRoutes(
  app: HttpApp,
  h: HttpContext,
  m: MediaHttpDeps & { shares: SharesApi },
): void {
  const sh = m.shares;

  app.get("/api/shares", async (req): Promise<SharesResponse> => {
    const { user } = requireUser(req);
    const base = shareBase(h, req);
    return {
      limits: sh.limits(),
      // Sharing off: the list is empty so clients hide the button and the "My shares" page.
      shares: sh.enabled ? sh.listActive(user.id).map((s) => sh.toOut(s, base)) : [],
    };
  });

  app.post("/api/shares", async (req, reply): Promise<ShareOut> => {
    const { user } = requireUser(req);
    const body = parse(ShareCreate, req.body);
    if (!sh.enabled) throw new HttpError(403, "sharing_disabled", "sharing is turned off");

    if (body.kind === "playlist") {
      const maxTracks = sh.config.maxPlaylistTracks;
      if (maxTracks === 0) {
        throw new HttpError(
          403,
          "playlist_sharing_disabled",
          "sharing whole playlists is turned off",
        );
      }
      if (body.startMs !== undefined || body.endMs !== undefined) {
        throw new HttpError(400, "invalid_request", "startMs and endMs do not apply to a playlist");
      }
      const pl = playlistTracks(app, h, m, req, user.id, parse(idParam, body.id), maxTracks);
      const limiter = h.svc.rateLimiters.shareCreate;
      const hit = limiter.hit(user.id);
      if (!hit.allowed) h.refuse(req, "share_create", hit.retryAfterSec);
      let row: ReturnType<typeof sh.createPlaylist>;
      try {
        row = sh.createPlaylist({
          userId: user.id,
          playlistId: body.id,
          name: pl.name,
          tracks: pl.tracks,
        });
      } catch (err) {
        limiter.release(user.id);
        throw err;
      }
      h.audit(req, {
        action: "share.create",
        details: {
          shareId: row.id,
          kind: row.kind,
          targetId: row.targetId,
          title: row.title.slice(0, 120),
          trackCount: pl.tracks.length,
        },
      });
      return reply.code(201).send(sh.toOut(row, shareBase(h, req)));
    }
    if (body.startMs === undefined || body.endMs === undefined) {
      throw new HttpError(400, "invalid_request", "startMs and endMs are required");
    }

    // The same scopes the stream routes use: a hidden or foreign target is a 404, never a 403.
    let libraryIds: string[];
    if (body.kind === "track") libraryIds = musicScope(app, h, req).libraryIds;
    else if (body.kind === "episode")
      libraryIds = m.podcasts ? podcastScope(h, req).libraryIds : [];
    else libraryIds = accessibleIds(app, req);
    const target = sh.targets.resolve(body.kind, parse(idParam, body.id), libraryIds);
    if (!target || !h.svc.libraries.hasRole(user.id, target.libraryId, "listener")) {
      throw notFound(body.kind);
    }

    let { startMs, endMs } = validateRange(
      target.kind,
      target.durationMs,
      body.startMs,
      body.endMs,
      sh.caps(),
    );
    if (target.type === "book") {
      const item = m.items.streamFiles([target.libraryId], target.id);
      const plan = item ? planBookRange(item.files, target.durationMs ?? 0, startMs, endMs) : null;
      if (!plan) {
        throw new HttpError(
          400,
          "range_too_short",
          "less than 5 seconds are left in this part of the recording; move the start a little earlier",
        );
      }
      ({ startMs, endMs } = plan);
    }

    if (!sh.builder.accepts("")) throw sh.refuseBusy();
    const limiter = h.svc.rateLimiters.shareCreate;
    const hit = limiter.hit(user.id);
    if (!hit.allowed) h.refuse(req, "share_create", hit.retryAfterSec);
    let row: ReturnType<typeof sh.create>;
    try {
      row = sh.create({ userId: user.id, target, startMs, endMs });
    } catch (err) {
      limiter.release(user.id);
      throw err;
    }
    h.audit(req, {
      action: "share.create",
      details: {
        shareId: row.id,
        kind: row.kind,
        targetId: row.targetId,
        title: row.title.slice(0, 120),
        startMs,
        endMs,
      },
    });
    let build: Promise<void>;
    try {
      build = sh.ensure(row);
    } catch (err) {
      sh.discard(row.id);
      limiter.release(user.id);
      throw err;
    }
    await sh.waitFor(build, sh.waitMs);
    const fresh = sh.byId(row.id) ?? row;
    return reply.code(201).send(sh.toOut(fresh, shareBase(h, req)));
  });

  app.get<{ Params: { id: string } }>("/api/shares/:id", async (req): Promise<ShareOut> => {
    const { user } = requireUser(req);
    const row = sh.byId(parse(idParam, req.params.id));
    if (!row || row.userId !== user.id || row.revokedAt !== null) throw notFound("share");
    return sh.toOut(row, shareBase(h, req));
  });

  app.delete<{ Params: { id: string } }>("/api/shares/:id", async (req, reply) => {
    const { user } = requireUser(req);
    const row = sh.byId(parse(idParam, req.params.id));
    // Someone else's link is a 404 for a member; an admin may revoke any.
    if (!row || (row.userId !== user.id && !user.isAdmin)) throw notFound("share");
    if (row.revokedAt === null) {
      await sh.revoke(row);
      h.audit(req, {
        action: "share.revoke",
        targetUserId: row.userId,
        details: {
          shareId: row.id,
          kind: row.kind,
          title: row.title.slice(0, 120),
          ...(row.kind === "playlist" ? { trackCount: sh.trackCount(row.id) } : {}),
          by: row.userId === user.id ? "owner" : "admin",
        },
      });
    }
    return reply.code(204).send();
  });

  app.get("/api/admin/shares", async (req): Promise<AdminSharesResponse> => {
    const q = parse(AdminSharesQuery, req.query);
    const base = shareBase(h, req);
    const { rows, nextCursor } = sh.listAdmin(q);
    const cached = await sh.cacheBytesByShare();
    return {
      shares: rows.map((r) => sh.toAdminOut(r, base, cached.get(r.id) ?? 0)),
      nextCursor,
    };
  });

  app.get("/api/admin/shares/cache", async (): Promise<ShareCacheSummary> => sh.cacheReport());

  app.post("/api/admin/shares/cache/clear", async (req): Promise<ShareCacheClearResponse> => {
    const body = parse(ShareCacheClear, req.body ?? {});
    const res = await sh.clearCache(body.shareId);
    if (!res) throw notFound("share");
    h.audit(req, {
      action: "share.cache_clear",
      details: { scope: body.shareId === undefined ? "all" : "one", shareId: body.shareId, ...res },
    });
    return res;
  });
}
