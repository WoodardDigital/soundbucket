import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Share } from "../../db/schema.js";
import { parseRange } from "../../playback/range.js";
import { serveLocalFile } from "../../podcasts/playback.js";
import { artPath } from "../../scan/covers.js";
import {
  PAGE_HEADERS,
  PLACEHOLDER_COVER,
  PLAYLIST_PAGE_HEADERS,
  renderEndedPage,
  renderPlaylistPage,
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
    const r = h.svc.rateLimiters.sharePublic.hit(h.rateKey(req));
    if (!r.allowed) h.refuse(req, "share_public", r.retryAfterSec);
  };
  /** The share when its link works, else the response status to answer with. */
  const check = (token: string) => {
    const c = sh.resolvePublic(token);
    return c.status === "ok" || c.status === "playlist"
      ? c
      : ({ ended: c.status === "ended" ? 410 : 404 } as const);
  };
  const gone = (status: number) =>
    new HttpError(status, status === 404 ? "not_found" : "share_ended", "this link has ended");
  const notFound = () => new HttpError(404, "not_found", "not found");
  const stillBuilding = () =>
    new HttpError(503, "share_preparing", "the clip is being prepared; try again in a moment", {
      "retry-after": "5",
    });

  app.get<{ Params: { token: string } }>("/s/:token", pub, async (req, reply) => {
    limit(req);
    const c = check(req.params.token);
    if ("ended" in c) return sendEnded(reply, c.ended);
    const base = shareBase(h, req);
    if (c.status === "playlist") {
      return reply
        .code(200)
        .headers(PLAYLIST_PAGE_HEADERS)
        .type("text/html; charset=utf-8")
        .send(
          renderPlaylistPage({
            token: c.share.token,
            title: c.share.title,
            totalMs: c.tracks.reduce((n, t) => n + (t.available ? t.endMs : 0), 0),
            origin: base || null,
            tracks: c.tracks.map((t) =>
              t.available
                ? { title: t.title, subtitle: t.subtitle, lengthMs: t.endMs, available: true }
                : { title: "", subtitle: null, lengthMs: 0, available: false },
            ),
          }),
        );
    }
    return reply
      .code(200)
      .headers(PLAYLIST_PAGE_HEADERS)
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

  /**
   * Serve a cached clip, cutting it first when it is missing: wait a while for the first listener, then
   * answer 503. `key` names the build (the share, or one song of a playlist), `ensure` starts it and
   * `recheck` says whether the link (and song) still work once the wait is over.
   */
  async function serveClip(
    req: FastifyRequest,
    reply: FastifyReply,
    o: {
      share: Share;
      file: string;
      key: string;
      etagSeed: string;
      name: string;
      ensure: () => Promise<void>;
      recheck: () => void;
    },
  ) {
    reply.headers(COMMON);
    let info = await stat(o.file).catch(() => null);
    if (!info) {
      // The file is a cache: rebuild it on demand, waiting a while for the first listener.
      if (!sh.builder.building(o.key) && sh.builder.recentlyFailed(o.key)) throw stillBuilding();
      await sh.waitFor(o.ensure(), sh.waitMs);
      // It may have been revoked or have expired while we waited.
      o.recheck();
      info = await stat(o.file).catch(() => null);
      if (!info) throw stillBuilding();
    }
    // Recency for the cache budget: the file is in use now.
    await sh.touch(o.file, info.mtimeMs);
    // A play is a request from byte 0 (HEAD and later ranges do not count).
    if (req.method === "GET") {
      const range = parseRange(req.headers.range, info.size);
      if (range.kind === "full" || (range.kind === "partial" && range.start === 0)) {
        sh.countPlay(o.share, h.clientIp(req));
      }
    }
    return serveLocalFile(
      req,
      reply,
      {
        path: o.file,
        size: info.size,
        etag: createHash("sha256")
          .update(`${o.etagSeed}:${info.size}:${Math.round(info.mtimeMs)}`)
          .digest("hex")
          .slice(0, 32),
        mime: "audio/mp4",
        name: o.name,
      },
      { attachment: false, release: () => undefined, cacheControl: "private, no-store" },
    );
  }

  app.get<{ Params: { token: string } }>("/s/:token/audio", pub, async (req, reply) => {
    limit(req);
    const c = check(req.params.token);
    if ("ended" in c) throw gone(c.ended);
    // A playlist link has no single clip: its songs are at /audio/<idx>.
    if (c.status !== "ok") throw notFound();
    const { share } = c;
    return serveClip(req, reply, {
      share,
      file: sh.clipFile(share),
      key: share.id,
      etagSeed: share.id,
      name: `${share.title.slice(0, 80)}.m4a`,
      ensure: () => sh.ensure(share),
      recheck: () => {
        const again = check(req.params.token);
        if ("ended" in again) throw gone(again.ended);
      },
    });
  });

  app.get<{ Params: { token: string; idx: string } }>(
    "/s/:token/audio/:idx",
    pub,
    async (req, reply) => {
      limit(req);
      if (!/^\d{1,4}$/.test(req.params.idx)) throw notFound();
      const idx = Number(req.params.idx);
      const unavailable = () =>
        new HttpError(404, "track_unavailable", "this song is no longer available");
      // One song is looked up, not the whole list: every Range request comes through here.
      const resolve = () => {
        const c = sh.resolvePublicTrack(req.params.token, idx);
        if (c.status === "track") return c;
        if (c.status === "playlist") {
          const track = c.tracks[idx];
          if (!track) throw notFound();
          if (!track.available) throw unavailable();
          return { share: c.share, track };
        }
        if (c.status === "ended") throw gone(410);
        if (c.status === "unknown") throw gone(404);
        throw notFound();
      };
      const { share, track } = resolve();
      return serveClip(req, reply, {
        share,
        file: sh.trackClipFile(share, idx),
        key: sh.trackJobKey(share.id, idx),
        etagSeed: `${share.id}:${idx}`,
        name: `${track.title.slice(0, 80)}.m4a`,
        ensure: () => sh.ensureTrack(share, track),
        recheck: () => void resolve(),
      });
    },
  );

  app.get<{ Params: { token: string } }>("/s/:token/cover", pub, async (req, reply) => {
    limit(req);
    const c = check(req.params.token);
    if ("ended" in c) throw gone(c.ended);
    reply.headers(COMMON).header("cache-control", "private, max-age=300");
    // A playlist: the first song that is still there; a clip: its own album or item.
    const hash =
      c.status === "playlist"
        ? (c.tracks.find((t) => t.available && t.coverHash)?.coverHash ?? null)
        : c.target.coverHash;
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
