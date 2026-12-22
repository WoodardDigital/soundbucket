import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { FastifyReply, FastifyRequest } from "fastify";
import { parseRange } from "../../playback/range.js";
import { serveLocalFile } from "../../podcasts/playback.js";
import { artPath } from "../../scan/covers.js";
import {
  PAGE_HEADERS,
  PLACEHOLDER_COVER,
  renderEndedPage,
  renderSharePage,
} from "../../shares/page.js";
import type { SharesApi } from "../../shares/service.js";
import type { HttpContext } from "../context.js";
import { HttpError } from "../errors.js";
import type { MediaHttpDeps } from "../media.js";
import type { HttpApp } from "../session.js";
import { shareBase } from "./shares.js";

/** Headers every public share response carries, whatever it is. */
const COMMON = {
  "x-robots-tag": "noindex",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const sendEnded = (reply: FastifyReply, status: number) =>
  reply.code(status).headers(PAGE_HEADERS).type("text/html; charset=utf-8").send(renderEndedPage());

/**
 * The public side of snippet sharing: `/s/<token>` (a page), `/s/<token>/audio` (the clip) and
 * `/s/<token>/cover`. No session; one per-address limiter. Nothing here names who shared it or what
 * else the server holds.
 */
export function sharePublicRoutes(
  app: HttpApp,
  h: HttpContext,
  m: MediaHttpDeps & { shares: SharesApi },
): void {
  const sh = m.shares;
  const pub = { config: { public: true } };

  // Every response under /s/ (JSON errors and unmatched paths too) is private and not indexed.
  app.addHook("onSend", async (req, reply) => {
    const path = req.url.split("?", 1)[0] ?? "";
    if (!(req.routeOptions.url ?? "").startsWith("/s/") && !/^\/s(?:\/|$)/.test(path)) return;
    if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
    for (const [k, v] of Object.entries(COMMON)) if (!reply.hasHeader(k)) reply.header(k, v);
  });

  const limit = (req: FastifyRequest) => {
    const r = h.svc.rateLimiters.sharePublic.hit(h.clientIp(req));
    if (!r.allowed) h.refuse(req, "share_public", r.retryAfterSec);
  };
  /** The share when its link works, else the response status to answer with. */
  const check = (token: string) => {
    const c = sh.resolvePublic(token);
    return c.status === "ok" ? c : ({ ended: c.status === "ended" ? 410 : 404 } as const);
  };
  const gone = (status: number) =>
    new HttpError(status, status === 404 ? "not_found" : "share_ended", "this link has ended");

  app.get<{ Params: { token: string } }>("/s/:token", pub, async (req, reply) => {
    limit(req);
    const c = check(req.params.token);
    if ("ended" in c) return sendEnded(reply, c.ended);
    const base = shareBase(h, req);
    return reply
      .code(200)
      .headers(PAGE_HEADERS)
      .type("text/html; charset=utf-8")
      .send(
        renderSharePage({
          token: c.share.token,
          kind: c.share.kind,
          title: c.share.title,
          subtitle: c.share.subtitle,
          lengthMs: c.share.endMs - c.share.startMs,
          origin: base || null,
        }),
      );
  });

  app.get<{ Params: { token: string } }>("/s/:token/audio", pub, async (req, reply) => {
    limit(req);
    const c = check(req.params.token);
    if ("ended" in c) throw gone(c.ended);
    const { share } = c;
    reply.headers(COMMON);
    const stillBuilding = () =>
      new HttpError(503, "share_preparing", "the clip is being prepared; try again in a moment", {
        "retry-after": "5",
      });
    let info = await stat(sh.clipFile(share)).catch(() => null);
    if (!info) {
      // The file is a cache: rebuild it on demand, waiting a while for the first listener.
      if (!sh.builder.building(share.id) && sh.builder.recentlyFailed(share.id)) {
        throw stillBuilding();
      }
      await sh.waitFor(sh.ensure(share), sh.waitMs);
      // It may have been revoked or have expired while we waited.
      const again = check(req.params.token);
      if ("ended" in again) throw gone(again.ended);
      info = await stat(sh.clipFile(share)).catch(() => null);
      if (!info) throw stillBuilding();
    }
    // A play is a request from byte 0 (HEAD and later ranges do not count).
    if (req.method === "GET") {
      const range = parseRange(req.headers.range, info.size);
      if (range.kind === "full" || (range.kind === "partial" && range.start === 0)) {
        sh.countPlay(share, h.clientIp(req));
      }
    }
    return serveLocalFile(
      req,
      reply,
      {
        path: sh.clipFile(share),
        size: info.size,
        etag: createHash("sha256")
          .update(`${share.id}:${info.size}:${Math.round(info.mtimeMs)}`)
          .digest("hex")
          .slice(0, 32),
        mime: "audio/mp4",
        name: `${share.title.slice(0, 80)}.m4a`,
      },
      { attachment: false, release: () => undefined, cacheControl: "private, no-store" },
    );
  });

  app.get<{ Params: { token: string } }>("/s/:token/cover", pub, async (req, reply) => {
    limit(req);
    const c = check(req.params.token);
    if ("ended" in c) throw gone(c.ended);
    reply.headers(COMMON).header("cache-control", "private, max-age=300");
    const hash = c.target.coverHash;
    if (hash) {
      const file = artPath(m.config.artDir, hash, "thumb");
      const info = await stat(file).catch(() => null);
      if (info) {
        return reply
          .type("image/jpeg")
          .header("content-length", String(info.size))
          .send(createReadStream(file));
      }
    }
    return reply.type("image/svg+xml").send(PLACEHOLDER_COVER);
  });
}
