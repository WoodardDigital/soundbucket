import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { ItemsQuery } from "@soundbucket/api";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { ftsQuery } from "../../items/search.js";
import { artPath } from "../../scan/covers.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import { accessibleIds, type MediaHttpDeps } from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(100);
const coverQuery = z.object({
  size: z.enum(["thumb", "full"]).default("thumb"),
  v: z.string().max(100).optional(),
});

/** Browse, search, detail, home and covers. Everything is scoped to the caller's libraries. */
export function itemRoutes(app: HttpApp, h: HttpContext, m: MediaHttpDeps): void {
  const { svc } = h;

  app.get("/api/items", async (req) => {
    const { user } = requireUser(req);
    const q = parse(ItemsQuery, req.query);
    let libraryIds = accessibleIds(app, req);
    if (q.library !== undefined) {
      if (!libraryIds.includes(q.library)) throw notFound("library", "not_found");
      libraryIds = [q.library];
    }
    if (q.q !== undefined && ftsQuery(q.q) === null) {
      throw new HttpError(400, "invalid_request", "q: search text has no searchable characters");
    }
    return m.items.list(user.id, {
      libraryIds,
      // `layout` is the wire name (older clients); it selects item kinds.
      kinds:
        q.layout === "all" ? ["book", "sermon"] : q.layout === "sermons" ? ["sermon"] : ["book"],
      q: q.q,
      sort: q.sort,
      order: q.order,
      status: q.status,
      limit: q.limit,
      offset: q.offset,
    });
  });

  app.get<{ Params: { id: string } }>("/api/items/:id", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const canDownload = new Map(
      svc.libraries.listAccessible(user.id).map((a) => [a.library.id, a.canDownload]),
    );
    const detail = m.items.get(
      user.id,
      accessibleIds(app, req),
      id,
      (lib) => canDownload.get(lib) ?? false,
    );
    if (!detail) throw notFound("item");
    return detail;
  });

  app.get<{ Params: { id: string } }>("/api/items/:id/bookmarks", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    if (!m.items.visibleItem(accessibleIds(app, req), id)) throw notFound("item");
    return { bookmarks: m.progress.listBookmarks(user.id, id) };
  });

  // Cacheable: the URL carries the art hash (?v=), so it is immutable.
  app.get<{ Params: { id: string } }>(
    "/api/items/:id/cover",
    { config: { cacheable: true } },
    async (req, reply) => {
      requireUser(req);
      const id = parse(idParam, req.params.id);
      const { size } = parse(coverQuery, req.query);
      const ids = accessibleIds(app, req);
      let cover = m.items.coverHash(ids, id);
      if (!cover.found) cover = m.music.albumCover(ids, id);
      if (!cover.found && m.podcasts) cover = m.podcasts.queries.coverHash(ids, id);
      if (!cover.found || !cover.hash) throw notFound("cover");
      const file = artPath(m.config.artDir, cover.hash, size);
      const info = await stat(file).catch(() => null);
      if (!info) throw notFound("cover");
      const etag = `"${cover.hash}-${size}"`;
      reply.header("etag", etag).header("cache-control", "private, max-age=31536000, immutable");
      const inm = req.headers["if-none-match"];
      if (inm?.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) {
        return reply.code(304).send();
      }
      return reply
        .header("content-type", "image/jpeg")
        .header("content-length", String(info.size))
        .send(createReadStream(file));
    },
  );
}

declare module "fastify" {
  interface FastifyContextConfig {
    /** The route sets its own `Cache-Control` (the cover routes); every other /api route is no-store. */
    cacheable?: boolean;
  }
}
