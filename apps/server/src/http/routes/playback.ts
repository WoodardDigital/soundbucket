import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { isProxied, requirePresign } from "../../storage/storage.js";
import type { HttpContext } from "../context.js";
import { serveDownload } from "../download.js";
import { notFound, parse } from "../errors.js";
import { accessibleIds, forViewer, type MediaHttpDeps, storeForLibraryId } from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(100);

export function playbackRoutes(app: HttpApp, h: HttpContext, m: MediaHttpDeps): void {
  // Direct play: one presigned GET URL per file. A local computation, no bucket request.
  app.get<{ Params: { id: string } }>("/api/items/:id/stream", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const item = m.items.streamFiles(accessibleIds(app, req), id);
    if (!item) throw notFound("item");
    app.authorizer.requireLibraryRole(req, item.libraryId, "listener");
    const ttl = m.config.stream.urlTtlSeconds;
    const store = storeForLibraryId(h, m, item.libraryId);
    // Drive has no presigned URLs: the player gets same-origin proxy URLs (session cookie, Range).
    const proxied = isProxied(store);
    if (proxied) {
      try {
        store.assertPlayable?.();
      } catch (err) {
        throw forViewer(err, h, user, item.libraryId);
      }
    }
    const files = await Promise.all(
      item.files.map(async (f) => ({
        fileId: f.id,
        idx: f.idx,
        url: proxied
          ? `/api/media/items/${encodeURIComponent(id)}/files/${encodeURIComponent(f.id)}`
          : await requirePresign(store).presignGet(f.key, ttl),
        offsetMs: f.offsetMs,
        durationMs: f.durationMs,
        mime: f.mime,
      })),
    );
    m.metrics.streamUrlsIssued.inc(files.length);
    void user;
    return { expiresAt: m.now() + ttl * 1000, files };
  });

  // Proxied playback of one file (Drive): inline, Range, no `can_download` needed, own stream cap.
  app.get<{ Params: { id: string; fileId: string } }>(
    "/api/media/items/:id/files/:fileId",
    async (req, reply) => {
      requireUser(req);
      const id = parse(idParam, req.params.id);
      const fileId = parse(idParam, req.params.fileId);
      const file = m.items.downloadFile(accessibleIds(app, req), id, fileId);
      if (!file) throw notFound("file");
      if (!isProxied(storeForLibraryId(h, m, file.libraryId))) throw notFound("file");
      return serveDownload(
        app,
        h,
        m,
        req,
        reply,
        file,
        { item: id, file: fileId },
        {
          requireDownload: false,
          inline: true,
          source: "stream_proxied",
        },
      );
    },
  );

  // Download proxy for the PWA's offline copies. Streams through the server with back-pressure.
  app.get<{ Params: { id: string; fileId: string }; Querystring: { bg?: string } }>(
    "/api/items/:id/files/:fileId/download",
    async (req, reply) => {
      requireUser(req);
      const id = parse(idParam, req.params.id);
      const fileId = parse(idParam, req.params.fileId);
      const file = m.items.downloadFile(accessibleIds(app, req), id, fileId);
      if (!file) throw notFound("file");
      return serveDownload(app, h, m, req, reply, file, { item: id, file: fileId });
    },
  );
}
