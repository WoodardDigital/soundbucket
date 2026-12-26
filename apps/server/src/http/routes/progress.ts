import { BookmarkPut, ProgressPut, SyncRequest } from "@soundbucket/api";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { immediate } from "../../db/client.js";
import { PlayInputError } from "../../music/plays.js";
import { ProgressInputError } from "../../progress/lww.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import { accessibleIds, type MediaHttpDeps, musicScope } from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(100);
const progressQuery = z.object({ updatedSince: z.coerce.number().int().min(0).optional() });
const deleteQuery = z.object({ clientUpdatedAt: z.coerce.number().int().min(0) });

const asHttp = (err: unknown): unknown =>
  err instanceof ProgressInputError ? new HttpError(400, err.code, err.message) : err;

/** Progress, bookmarks and the batch sync used by the offline queues. */
export function progressRoutes(
  app: HttpApp,
  h: HttpContext,
  m: MediaHttpDeps,
  db: Parameters<typeof immediate>[0],
): void {
  const { svc } = h;

  /** Writes are limited per session (120 a minute). */
  const writeLimit = (req: Parameters<typeof requireUser>[0]) => {
    const { session } = requireUser(req);
    const r = svc.rateLimiters.progressWrite.hit(session.id);
    if (!r.allowed) h.refuse(req, "progress_write", r.retryAfterSec);
  };

  app.put<{ Params: { itemId: string } }>("/api/progress/books/:itemId", async (req) => {
    const { user } = requireUser(req);
    const itemId = parse(idParam, req.params.itemId);
    writeLimit(req);
    const body = parse(ProgressPut, req.body);
    if (!m.items.visibleItem(accessibleIds(app, req), itemId)) throw notFound("item");
    try {
      return m.progress.writeProgress(user.id, itemId, body);
    } catch (err) {
      throw asHttp(err);
    }
  });

  // "Mark as not started": resets the book to unstarted. The reset row travels through the progress
  // change feed (`GET /api/progress?updatedSince`, `POST /api/sync`) like any newer write. Idempotent.
  app.delete<{ Params: { id: string } }>("/api/items/:id/progress", async (req, reply) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    writeLimit(req);
    if (!m.items.visibleItem(accessibleIds(app, req), id)) throw notFound("item");
    m.progress.clearProgress(user.id, id);
    return reply.code(204).send();
  });

  // Episode progress is the book model: one position per user and episode, last write wins.
  app.put<{ Params: { id: string } }>("/api/progress/episodes/:id", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    writeLimit(req);
    const body = parse(ProgressPut, req.body);
    if (!m.podcasts?.queries.visibleEpisode(accessibleIds(app, req), id)) {
      throw notFound("episode");
    }
    try {
      return m.progress.writeProgress(user.id, id, body, { targetType: "episode" });
    } catch (err) {
      throw asHttp(err);
    }
  });

  app.get("/api/progress", async (req) => {
    const { user } = requireUser(req);
    const q = parse(progressQuery, req.query);
    const libIds = accessibleIds(app, req);
    const rows = m.progress.listProgress(user.id, null, q.updatedSince);
    // Check visibility only for the returned targets, not every item the member can reach.
    const itemIds = rows.filter((r) => r.targetType !== "episode").map((r) => r.targetId);
    const visible = itemIds.length > 0 ? m.items.visibleIds(libIds, itemIds) : new Set<string>();
    const episodeIds = rows.filter((r) => r.targetType === "episode").map((r) => r.targetId);
    const visibleEpisodes =
      episodeIds.length > 0 && m.podcasts
        ? m.podcasts.queries.visibleEpisodeIds(libIds, episodeIds)
        : new Set<string>();
    return {
      progress: rows.filter((r) =>
        r.targetType === "episode" ? visibleEpisodes.has(r.targetId) : visible.has(r.targetId),
      ),
    };
  });

  // Pull for the native client: upserts and tombstones since a server time (reads are not rate limited).
  app.get("/api/bookmarks", async (req) => {
    const { user } = requireUser(req);
    const q = parse(progressQuery, req.query);
    const rows = m.progress.listBookmarksSince(user.id, q.updatedSince);
    if (rows.length === 0) return { bookmarks: [] };
    const visible = m.items.visibleIds(accessibleIds(app, req), [
      ...new Set(rows.map((b) => b.itemId)),
    ]);
    return { bookmarks: rows.filter((b) => visible.has(b.itemId)) };
  });

  app.put<{ Params: { id: string } }>("/api/bookmarks/:id", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    writeLimit(req);
    const body = parse(BookmarkPut, req.body);
    const item = m.items.visibleItem(accessibleIds(app, req), body.itemId);
    if (!item) throw notFound("item");
    try {
      return m.progress.writeBookmark(user.id, id, body, item.durationMs);
    } catch (err) {
      throw asHttp(err);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/bookmarks/:id", async (req, reply) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    writeLimit(req);
    const q = parse(deleteQuery, req.query);
    try {
      m.progress.deleteBookmark(user.id, id, q.clientUpdatedAt);
    } catch (err) {
      throw asHttp(err);
    }
    return reply.code(204).send();
  });

  app.post("/api/sync", async (req) => {
    const { user } = requireUser(req);
    writeLimit(req);
    const body = parse(SyncRequest, req.body);
    const libIds = accessibleIds(app, req);
    const code = (err: unknown): { code: string } =>
      err instanceof ProgressInputError ? { code: err.code } : { code: "internal_error" };

    const progress = immediate(db, (tx) =>
      body.progress.map((e) => {
        const targetType = e.targetType;
        const visible =
          targetType === "episode"
            ? m.podcasts?.queries.visibleEpisode(libIds, e.itemId)
            : m.items.visibleItem(libIds, e.itemId);
        if (!visible) {
          return {
            itemId: e.itemId,
            targetType,
            applied: false,
            progress: null,
            error: { code: "not_found" },
          };
        }
        try {
          const r = m.progress.writeProgress(user.id, e.itemId, e, { tx, targetType });
          return {
            itemId: e.itemId,
            targetType,
            applied: r.applied,
            progress: r.progress,
            error: null,
          };
        } catch (err) {
          if (!(err instanceof ProgressInputError)) throw err;
          return {
            itemId: e.itemId,
            targetType,
            applied: false,
            progress: null,
            error: code(err),
          };
        }
      }),
    );

    const bookmarks = immediate(db, (tx) =>
      body.bookmarks.map((e) => {
        try {
          if (e.op === "delete") {
            const r = m.progress.deleteBookmark(user.id, e.id, e.clientUpdatedAt, tx);
            return { id: e.id, applied: r?.applied ?? false, bookmark: null, error: null };
          }
          const item = m.items.visibleItem(libIds, e.itemId);
          if (!item)
            return { id: e.id, applied: false, bookmark: null, error: { code: "not_found" } };
          const r = m.progress.writeBookmark(user.id, e.id, e, item.durationMs, tx);
          return { id: e.id, applied: r.applied, bookmark: r.bookmark, error: null };
        } catch (err) {
          if (!(err instanceof ProgressInputError)) throw err;
          return { id: e.id, applied: false, bookmark: null, error: code(err) };
        }
      }),
    );
    // Music play history (append-only; nothing else is written for music).
    const scope = musicScope(app, h, req);
    const plays = body.plays.map((e) => {
      try {
        const r = m.plays.record(user.id, scope, e);
        return { clientId: e.clientId, recorded: r.recorded, error: null };
      } catch (err) {
        if (!(err instanceof PlayInputError)) throw err;
        return { clientId: e.clientId, recorded: false, error: { code: err.code } };
      }
    });
    return { progress, bookmarks, plays };
  });
}
