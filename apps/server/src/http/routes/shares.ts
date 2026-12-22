import {
  AdminSharesQuery,
  type AdminSharesResponse,
  ShareCreate,
  type ShareOut,
  type SharesResponse,
} from "@soundbucket/api";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { planBookRange, validateRange } from "../../shares/range.js";
import type { SharesApi } from "../../shares/service.js";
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
    return { shares: rows.map((r) => sh.toAdminOut(r, base)), nextCursor };
  });
}
