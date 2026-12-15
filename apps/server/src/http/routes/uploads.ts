import { CreateLibraryRequest, CreateUploadRequest, UpdateLibraryRequest } from "@soundbucket/api";
import { z } from "zod";
import { requireAdmin, requireUser } from "../../auth/authorize.js";
import type { UploadsService } from "../../uploads/index.js";
import type { HttpContext } from "../context.js";
import { HttpError, parse } from "../errors.js";
import type { HttpApp } from "../session.js";
import { createDriveLibrary } from "./drive.js";

const idParam = z.string().min(1).max(64);

function userLibraryView(
  lib: {
    id: string;
    name: string;
    kind: string;
    bookLayout: string;
    ownerUserId: string | null;
  },
  userId: string,
) {
  return {
    id: lib.id,
    name: lib.name,
    kind: lib.kind,
    bookLayout: lib.bookLayout,
    role: "library_admin" as const,
    canDownload: true,
    canUpload: true,
    owned: lib.ownerUserId === userId,
  };
}

export function uploadRoutes(
  app: HttpApp,
  h: HttpContext,
  uploads: UploadsService,
  chunkBytes: number,
): void {
  const { svc } = h;

  const startLimit = (req: Parameters<typeof requireUser>[0]) => {
    const { user } = requireUser(req);
    const r = svc.rateLimiters.uploadStart.hit(user.id);
    if (!r.allowed) h.refuse(req, "upload_start", r.retryAfterSec);
  };
  const readLimit = (req: Parameters<typeof requireUser>[0]) => {
    const { session } = requireUser(req);
    const r = svc.rateLimiters.uploadRead.hit(session.id);
    if (!r.allowed) h.refuse(req, "upload_read", r.retryAfterSec);
  };

  // --- sessions ---------------------------------------------------------------------------------

  app.post("/api/uploads", async (req, reply) => {
    // Read-only and kill switch first: before any DB write or storage call. A Drive library is not
    // governed by the S3 read-only switch.
    uploads.assertUploadsOnForLibrary((req.body as { libraryId?: unknown } | null)?.libraryId);
    const body = parse(CreateUploadRequest, req.body);
    startLimit(req);
    const upload = await uploads.sessions.create(requireUser(req).user, body);
    return reply.code(201).send({ upload });
  });

  app.get("/api/uploads", async (req) => {
    readLimit(req);
    const q = parse(
      z.object({
        status: z.enum(["open", "completing", "finished", "all"]).default("open"),
        limit: z.coerce.number().int().min(1).max(50).default(20),
        all: z.enum(["1", "true"]).optional(),
      }),
      req.query,
    );
    const { user } = requireUser(req);
    return {
      uploads: await uploads.sessions.list(user, {
        status: q.status,
        limit: q.limit,
        all: q.all !== undefined && user.isAdmin,
      }),
    };
  });

  app.get<{ Params: { id: string } }>("/api/uploads/:id", async (req) => {
    readLimit(req);
    return {
      upload: await uploads.sessions.get(requireUser(req).user, parse(idParam, req.params.id)),
    };
  });

  app.post<{ Params: { id: string } }>("/api/uploads/:id/complete", async (req, reply) => {
    uploads.assertUploadsOnForUpload(req.params.id);
    startLimit(req);
    const upload = await uploads.sessions.complete(
      requireUser(req).user,
      parse(idParam, req.params.id),
    );
    return reply.code(202).send({ upload });
  });

  app.delete<{ Params: { id: string } }>("/api/uploads/:id", async (req, reply) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    await uploads.sessions.abort(user, id);
    return reply.code(204).send();
  });

  app.delete<{ Params: { id: string; fileId: string } }>(
    "/api/uploads/:id/files/:fileId",
    async (req, reply) => {
      await uploads.sessions.cancelFile(
        requireUser(req).user,
        parse(idParam, req.params.id),
        parse(idParam, req.params.fileId),
      );
      return reply.code(204).send();
    },
  );

  // The part route has its own raw-stream content-type parser. It lives in an encapsulated scope so
  // no other route loses its JSON parsing; the stream is piped, never buffered.
  void app.register(async (inst) => {
    inst.addContentTypeParser("application/octet-stream", (_req, payload, done) => {
      done(null, payload);
    });
    inst.put<{ Params: { id: string; fileId: string; n: string } }>(
      "/api/uploads/:id/files/:fileId/parts/:n",
      {
        bodyLimit: chunkBytes,
        // `bodyLimit` only guards a declared Content-Length. A chunked/unsized body is refused here,
        // before the stream is handed on, and the connection is closed so nothing keeps streaming.
        preParsing: async (req, reply, payload) => {
          const h = req.headers["content-length"];
          if (typeof h === "string" && /^\d+$/.test(h)) return payload;
          reply.raw.once("finish", () => req.raw.destroy());
          throw new HttpError(
            400,
            "bad_part_size",
            "A part must be sent with a Content-Length header.",
            { connection: "close" },
          );
        },
      },
      async (req) => {
        const { user } = requireUser(req);
        uploads.assertUploadsOnForUpload(req.params.id);
        const body = req.body as { pipe?: unknown } | undefined;
        if (!body || typeof body.pipe !== "function") {
          throw new HttpError(
            415,
            "unsupported_media_type",
            "send the part as application/octet-stream",
          );
        }
        const header = req.headers["content-length"];
        const contentLength =
          typeof header === "string" && /^\d+$/.test(header) ? Number(header) : null;
        const ac = new AbortController();
        req.raw.once("close", () => {
          if (!req.raw.complete) ac.abort();
        });
        return uploads.sessions.putPart(user, {
          uploadId: parse(idParam, req.params.id),
          fileId: parse(idParam, req.params.fileId),
          n: Number(req.params.n),
          contentLength,
          body: req.body as NodeJS.ReadableStream as never,
          signal: ac.signal,
        });
      },
    );
  });

  // --- uploaded content --------------------------------------------------------------------------

  app.get("/api/uploaded", async (req) => {
    readLimit(req);
    const q = parse(
      z.object({
        library: idParam.optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
        offset: z.coerce.number().int().min(0).default(0),
      }),
      req.query,
    );
    return uploads.uploaded.browse(requireUser(req).user, {
      libraryId: q.library,
      limit: q.limit,
      offset: q.offset,
    });
  });

  app.delete<{ Params: { id: string } }>("/api/uploaded/groups/:id", async (req) =>
    uploads.uploaded.remove(requireUser(req).user, "group", parse(idParam, req.params.id)),
  );
  app.delete<{ Params: { id: string } }>("/api/uploaded/objects/:id", async (req) =>
    uploads.uploaded.remove(requireUser(req).user, "object", parse(idParam, req.params.id)),
  );

  // --- user libraries ---------------------------------------------------------------------------

  app.post("/api/libraries", async (req, reply) => {
    const body = parse(CreateLibraryRequest, req.body);
    const { user } = requireUser(req);
    if (body.source?.type === "gdrive") {
      // Phase 6: a library on the caller's own Drive. No S3 gate, quota or `max_libraries` applies.
      return createDriveLibrary(h, req, reply, { ...body, source: body.source });
    }
    if (body.kind === "podcast") {
      // Podcast libraries are created by admins on the bucket, or by users on their own Drive.
      throw new HttpError(
        400,
        "invalid_request",
        "Podcast libraries can only be created on a Google Drive folder here.",
      );
    }
    uploads.assertCanCreateLibraries();
    const r = svc.rateLimiters.libraryCreate.hit(user.id);
    if (!r.allowed) h.refuse(req, "library_create", r.retryAfterSec);
    const library = uploads.createLibrary(user, {
      name: body.name,
      kind: body.kind,
      bookLayout: body.bookLayout,
    });
    h.deps.libraryCreated?.(library);
    return reply.code(201).send({ library: userLibraryView(library, user.id) });
  });

  app.patch<{ Params: { id: string } }>("/api/libraries/:id", async (req) => {
    const body = parse(UpdateLibraryRequest, req.body);
    const { user } = requireUser(req);
    const { library, layoutChanged } = uploads.updateLibrary(
      user,
      parse(idParam, req.params.id),
      body,
    );
    if (layoutChanged) h.deps.libraryLayoutChanged?.(library);
    return { library: userLibraryView(library, user.id) };
  });

  // --- admin ------------------------------------------------------------------------------------

  app.get("/api/admin/uploads", async (req) => {
    requireAdmin(req);
    return uploads.adminList();
  });

  app.delete<{ Params: { id: string } }>("/api/admin/uploads/:id", async (req, reply) => {
    await uploads.adminAbort(requireAdmin(req).user, parse(idParam, req.params.id));
    return reply.code(204).send();
  });
}
