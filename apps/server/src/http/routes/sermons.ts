import { SermonPlayedPut, SermonsQuery } from "@soundbucket/api";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { ftsQuery } from "../../items/search.js";
import { ProgressInputError } from "../../progress/lww.js";
import { progressOf } from "../../sermons/service.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import { accessibleIds, type MediaHttpDeps } from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(100);

/**
 * Sermons: browse (with preacher and series facets), detail and the played toggle. Everything is
 * scoped to the sermons libraries the caller can reach. Streaming, downloads, bookmarks and progress
 * writes keep using the book routes with the sermon's id.
 */
export function sermonRoutes(app: HttpApp, h: HttpContext, m: MediaHttpDeps): void {
  const { svc } = h;
  const libs = (req: Parameters<typeof accessibleIds>[1]) =>
    m.sermons.sermonLibraries(accessibleIds(app, req));

  app.get("/api/sermons", async (req) => {
    const { user } = requireUser(req);
    const q = parse(SermonsQuery, req.query);
    if (q.q !== undefined && ftsQuery(q.q) === null) {
      throw new HttpError(400, "invalid_request", "q: search text has no searchable characters");
    }
    const libraryIds = libs(req);
    const page = m.sermons.list(user.id, {
      libraryIds,
      preacher: q.preacher,
      series: q.series,
      q: q.q,
      status: q.status,
      sort: q.sort,
      limit: q.limit,
      offset: q.offset,
    });
    return { ...page, facets: m.sermons.facets(libraryIds, q.preacher) };
  });

  app.get<{ Params: { id: string } }>("/api/sermons/:id", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const canDownload = new Map(
      svc.libraries.listAccessible(user.id).map((a) => [a.library.id, a.canDownload]),
    );
    const detail = m.sermons.get(user.id, libs(req), id, (lib) => canDownload.get(lib) ?? false);
    if (!detail) throw notFound("sermon");
    return detail;
  });

  app.post<{ Params: { id: string } }>("/api/sermons/:id/played", async (req) => {
    const { user, session } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const body = parse(SermonPlayedPut, req.body);
    const limit = svc.rateLimiters.progressWrite.hit(session.id);
    if (!limit.allowed) h.refuse(req, "progress_write", limit.retryAfterSec);
    const detail = m.sermons.get(user.id, libs(req), id, () => false);
    if (!detail) throw notFound("sermon");
    const item = m.items.visibleItem([detail.libraryId], id);
    const durationMs = Math.max(item?.durationMs ?? detail.durationMs ?? 0, 1);
    // Last write wins: stamp it after whatever the member's devices wrote last.
    const last = m.progress.getProgress(user.id, id)?.clientUpdatedAt ?? 0;
    try {
      const r = m.progress.writeProgress(
        user.id,
        id,
        {
          positionMs: body.played ? durationMs : 0,
          durationMs,
          isFinished: body.played,
          clientUpdatedAt: Math.max(m.now(), last + 1),
          deviceId: "server:sermon-played",
          streamed: false,
        },
        { history: false },
      );
      return progressOf(r.progress);
    } catch (err) {
      if (err instanceof ProgressInputError) throw new HttpError(400, err.code, err.message);
      throw err;
    }
  });
}
