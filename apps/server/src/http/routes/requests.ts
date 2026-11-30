import { createHash, timingSafeEqual } from "node:crypto";
import { CreateRequestBody, RejectRequestBody } from "@soundbucket/api";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { RateLimiter } from "../../auth/rate-limit.js";
import { MUSIC_REQUEST_STATUSES } from "../../db/schema.js";
import type { CoverFetcher } from "../../lidarr/covers.js";
import type { LidarrMetrics } from "../../lidarr/metrics.js";
import { type LidarrService, toHttpError } from "../../lidarr/service.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import type { HttpApp } from "../session.js";

/** Phase 7 wiring of the routes. `service` is null when Lidarr is not configured. */
export interface LidarrHttpDeps {
  service: LidarrService | null;
  covers: CoverFetcher | null;
  metrics: Pick<LidarrMetrics, "webhooks">;
}

const idParam = z.string().min(1).max(40);
const listQuery = z.object({
  mine: z
    .enum(["0", "1", "true", "false"])
    .optional()
    .transform((v) => v === "1" || v === "true"),
  status: z.enum(MUSIC_REQUEST_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(40).optional(),
});
const searchQuery = z.object({ q: z.string().trim().min(2).max(100) });
const coverQuery = z.object({ u: z.string().min(1).max(600) });

/** Browser/app cache lifetime of a proxied request cover: the proxy's own 24 h TTL. */
const COVER_MAX_AGE_SEC = 86_400;

const digest = (s: string) => createHash("sha256").update(s).digest();
const WEBHOOK_AUDIT_INTERVAL_MS = 60_000;

const disabled = () => new HttpError(404, "lidarr_disabled", "Lidarr is not configured");

export function requestRoutes(app: HttpApp, h: HttpContext, dep: LidarrHttpDeps): void {
  const { service } = dep;
  const now = () => h.svc.now();
  const searchLimit = new RateLimiter({ limit: 20, windowMs: 60_000, now });
  const hookLimit = new RateLimiter({ limit: 60, windowMs: 60_000, now });
  const lastHookAudit = new Map<string, number>();

  const on = (): LidarrService => {
    if (!service) throw disabled();
    return service;
  };

  app.get("/api/requests/config", async (req) => {
    const { user } = requireUser(req);
    if (!service) {
      return { enabled: false, canRequest: false, mode: "off", remainingToday: null, maxOpen: 0 };
    }
    return service.config(user);
  });

  app.get("/api/requests/search", async (req) => {
    const s = on();
    const { user, session } = requireUser(req);
    s.assertCanRequest(user);
    const { q } = parse(searchQuery, req.query);
    const r = searchLimit.hit(session.userId);
    if (!r.allowed) h.refuse(req, "request_search", r.retryAfterSec);
    return s.search(user, q);
  });

  // Cacheable, but not immutable: the URL names a Cover Art Archive image, which can be replaced
  // upstream (e.g. `release-group/<mbid>/front`), so a day (the proxy's own TTL) plus an ETag.
  app.get("/api/requests/cover", { config: { cacheable: true } }, async (req, reply) => {
    const s = on();
    const { user } = requireUser(req);
    if (!s.canRequest(user) && !s.isApprover(user)) throw notFound("cover");
    const { u } = parse(coverQuery, req.query);
    const img = await dep.covers?.get(u);
    if (!img) throw notFound("cover", "cover_not_found");
    const etag = `"${createHash("sha256").update(img.body).digest("base64url").slice(0, 32)}"`;
    reply.header("etag", etag).header("cache-control", `private, max-age=${COVER_MAX_AGE_SEC}`);
    const inm = req.headers["if-none-match"];
    if (inm?.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) {
      return reply.code(304).send();
    }
    return reply
      .header("content-type", img.contentType)
      .header("content-length", img.body.length)
      .header("x-content-type-options", "nosniff")
      .send(img.body);
  });

  app.post("/api/requests", async (req, reply) => {
    const s = on();
    const { user } = requireUser(req);
    const body = parse(CreateRequestBody, req.body);
    const { request, joined } = await s.create(user, body.mbid);
    if (joined) {
      h.audit(req, {
        action: "request.create",
        details: { requestId: request.id, mbid: request.mbidReleaseGroup, joined: true },
      });
      return reply.code(200).send({ request: s.view(request, user), joined: true });
    }
    h.audit(req, {
      action: "request.create",
      details: { requestId: request.id, mbid: request.mbidReleaseGroup, status: request.status },
    });
    return reply.code(201).send({ request: s.view(request, user) });
  });

  app.get("/api/requests", async (req) => {
    const s = on();
    const { user } = requireUser(req);
    // No permission check: someone who may no longer request can still see what they asked for.
    const q = parse(listQuery, req.query);
    const { requests, nextCursor } = s.list(user, q);
    const approver = s.isApprover(user);
    return { requests: requests.map((r) => s.view(r, user, { approver })), nextCursor };
  });

  app.get<{ Params: { id: string } }>("/api/requests/:id", async (req) => {
    const s = on();
    const { user } = requireUser(req);
    return { request: s.view(s.get(user, parse(idParam, req.params.id)), user) };
  });

  app.post<{ Params: { id: string } }>("/api/requests/:id/approve", async (req) => {
    const s = on();
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const r = await s.approve(user, id);
    h.audit(req, { action: "request.approve", details: { requestId: id, status: r.status } });
    return { request: s.view(r, user) };
  });

  app.post<{ Params: { id: string } }>("/api/requests/:id/reject", async (req) => {
    const s = on();
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const body = parse(RejectRequestBody, req.body);
    const r = s.reject(user, id, body.reason);
    h.audit(req, { action: "request.reject", details: { requestId: id } });
    return { request: s.view(r, user) };
  });

  app.post<{ Params: { id: string } }>("/api/requests/:id/cancel", async (req) => {
    const s = on();
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const r = s.cancel(user, id);
    h.audit(req, { action: "request.cancel", details: { requestId: id } });
    return { request: s.view(r, user) };
  });

  app.delete<{ Params: { id: string } }>("/api/requests/:id", async (req, reply) => {
    const s = on();
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const status = s.delete(user, id);
    h.audit(req, { action: "request.delete", details: { requestId: id, status } });
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>("/api/requests/:id/retry", async (req) => {
    const s = on();
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const r = await s.retry(user, id);
    h.audit(req, { action: "request.retry", details: { requestId: id, status: r.status } });
    return { request: s.view(r, user) };
  });

  // Server admins only (the session hook enforces /api/admin/* by pattern).
  app.get("/api/admin/lidarr", async () => {
    const s = on();
    try {
      return await s.adminStatus();
    } catch (err) {
      throw toHttpError(err);
    }
  });

  // --- webhook (basic auth, no session, no CSRF) ----------------------------------------------

  const basicOk = (header: string | undefined): boolean => {
    const password = service?.settings.webhookPassword ?? "";
    const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header ?? "");
    const decoded = m?.[1] ? Buffer.from(m[1], "base64").toString("utf8") : "";
    const i = decoded.indexOf(":");
    const user = i >= 0 ? decoded.slice(0, i) : decoded;
    const pass = i >= 0 ? decoded.slice(i + 1) : "";
    // Both halves are always compared, over fixed-length digests.
    const a = timingSafeEqual(digest(user), digest("lidarr"));
    const b = timingSafeEqual(digest(pass), digest(password));
    return password !== "" && m !== null && a && b;
  };

  app.post(
    "/api/hooks/lidarr",
    {
      config: { public: true },
      bodyLimit: 1024 * 1024,
      // Before body parsing: an unauthenticated caller learns nothing and costs nothing.
      onRequest: async (req) => {
        if (!service) throw disabled();
        if (!service.webhookEnabled) throw notFound("resource");
        const ip = h.clientIp(req);
        const r = hookLimit.hit(ip);
        if (!r.allowed) h.refuse(req, "lidarr_webhook", r.retryAfterSec);
        if (!basicOk(req.headers.authorization)) {
          dep.metrics.webhooks.inc({ event: "none", outcome: "unauthorized" });
          const last = lastHookAudit.get(ip);
          if (last === undefined || now() - last >= WEBHOOK_AUDIT_INTERVAL_MS) {
            lastHookAudit.set(ip, now());
            if (lastHookAudit.size > 10_000) lastHookAudit.clear();
            h.audit(req, { action: "lidarr.webhook_auth_failed", actorUserId: null });
          }
          throw new HttpError(401, "unauthorized", "unauthorized", {
            "www-authenticate": 'Basic realm="soundbucket"',
          });
        }
      },
    },
    async (req, reply) => {
      const s = on();
      const out = s.handleWebhook(req.body);
      dep.metrics.webhooks.inc({
        event: KNOWN_EVENTS.has(out.event) ? out.event : "other",
        outcome: out.status === 202 ? "queued" : "ok",
      });
      return reply.code(out.status).send(out.body);
    },
  );
}

const KNOWN_EVENTS = new Set([
  "Test",
  "Grab",
  "Download",
  "Rename",
  "Retag",
  "AlbumDelete",
  "ArtistDelete",
  "DownloadFailure",
  "ImportFailure",
]);
