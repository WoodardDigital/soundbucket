import { CreateLibraryRequest, RenameDriveConnectionRequest } from "@soundbucket/api";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAdmin, requireUser } from "../../auth/authorize.js";
import { DRIVE_MODES } from "../../config.js";
import type { DriveService } from "../../drive/index.js";
import type { CreateDriveLibrary } from "../../drive/libraries.js";
import { driveHttpError } from "../../drive/service.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import { type HttpApp, totpRequired } from "../session.js";

const idParam = z.string().min(1).max(64);

/** Where the browser lands after Google. No secret, no Google value: only our own ids and codes. */
const CONNECT_PAGE = "/library/drive/connect";
/**
 * The same, for a flow the native app started (`client: "app"`). With App Links configured
 * (`SB_ANDROID_CERT_SHA256`), this server's verified https link, which only the app signed
 * with that certificate can open; otherwise the app's custom URL scheme, which any app could
 * register (the confirm code is still useless without the owner's session).
 */
const APP_CONNECT_URL = "soundbucket://drive/connected";
const APP_LINK_PATH = "/app/drive/connected";

/** `POST /api/libraries` with `source.type = "gdrive"` (shared by the uploads and Drive route sets). */
export async function createDriveLibrary(
  h: HttpContext,
  req: FastifyRequest,
  reply: FastifyReply,
  body: CreateDriveLibrary,
) {
  const { user } = requireUser(req);
  const drive = h.deps.drive;
  if (!drive?.libraries) {
    throw new HttpError(409, "drive_disabled", "Google Drive is turned off on this server.");
  }
  const r = h.svc.rateLimiters.libraryCreate.hit(user.id);
  if (!r.allowed) h.refuse(req, "library_create", r.retryAfterSec);
  const library = await drive.libraries.create(user, body);
  h.audit(req, {
    action: "drive.library_create",
    details: { libraryId: library.id, kind: library.kind },
  });
  h.deps.libraryCreated?.(library);
  return reply.code(201).send({
    library: {
      id: library.id,
      name: library.name,
      kind: library.kind,
      bookLayout: library.bookLayout,
      role: "library_admin" as const,
      canDownload: true,
      canUpload: true,
      owned: true,
      storageType: "gdrive" as const,
    },
  });
}

export function driveRoutes(
  app: HttpApp,
  h: HttpContext,
  drive: DriveService,
  /** Mount `POST /api/libraries` here when the uploads routes (which own it) are absent. */
  opts: { libraryCreate?: boolean; libraryDelete?: boolean } = {},
): void {
  if (opts.libraryCreate) {
    app.post("/api/libraries", async (req, reply) => {
      const body = parse(CreateLibraryRequest, req.body);
      if (body.source?.type !== "gdrive") {
        throw new HttpError(409, "user_libraries_disabled", "Users cannot create libraries here.");
      }
      return createDriveLibrary(h, req, reply, { ...body, source: body.source });
    });
  }
  const connectLimit = (req: Parameters<typeof requireUser>[0]) => {
    const { user } = requireUser(req);
    const r = h.svc.rateLimiters.driveConnect.hit(user.id);
    if (!r.allowed) h.refuse(req, "drive_connect", r.retryAfterSec);
  };

  app.get("/api/drive/status", async (req) => drive.status(requireUser(req).user));

  app.post("/api/drive/connections", async (req, reply) => {
    const body = parse(
      z.object({
        mode: z.enum(DRIVE_MODES),
        label: z.string().max(200).optional(),
        scopeLevel: z.enum(["read", "write"]).optional(),
        clientId: z.string().max(300).optional(),
        clientSecret: z.string().max(300).optional(),
        serviceAccountKey: z
          .union([z.string().max(65_536), z.record(z.string(), z.unknown())])
          .optional(),
      }),
      req.body,
    );
    const { user } = requireUser(req);
    connectLimit(req);
    const connection = await drive.createConnection(user, body);
    return reply.code(201).send({ connection });
  });

  app.get("/api/drive/connections", async (req) => {
    const q = parse(z.object({ all: z.enum(["0", "1"]).optional() }), req.query);
    if (q.all === "1") {
      requireAdmin(req);
      return { connections: drive.listAll() };
    }
    return { connections: drive.list(requireUser(req).user) };
  });

  app.get<{ Params: { id: string } }>("/api/drive/connections/:id", async (req) => ({
    connection: drive.get(requireUser(req).user, parse(idParam, req.params.id)),
  }));

  app.post<{ Params: { id: string } }>("/api/drive/connections/:id/authorize", async (req) => {
    const body = parse(
      z.object({
        replaceAccount: z.boolean().optional(),
        client: z.enum(["web", "app"]).optional(),
      }),
      req.body,
    );
    const { user } = requireUser(req);
    connectLimit(req);
    return drive.authorize(user, parse(idParam, req.params.id), body);
  });

  // An app-started flow ends here: the owner's session presents the code from the redirect.
  app.post<{ Params: { id: string } }>("/api/drive/connections/:id/confirm", async (req) => {
    const body = parse(z.object({ code: z.string().min(1).max(200) }), req.body);
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const r = h.svc.rateLimiters.driveCallback.hit(h.clientIp(req));
    if (!r.allowed) h.refuse(req, "drive_callback", r.retryAfterSec);
    if (!drive.config.enabled) {
      throw new HttpError(409, "drive_disabled", "Google Drive is turned off on this server.");
    }
    const res = await drive.confirm(user, id, body.code).catch((e: unknown) => {
      throw driveHttpError(e);
    });
    if (res.result === "ok") {
      h.audit(req, {
        action: res.reconnected ? "drive.reconnect" : "drive.connect",
        details: { replacedAccount: res.replacedAccount, client: "app" },
      });
    } else {
      h.audit(req, {
        action: "drive.credential_failed",
        details: { reason: res.reason, client: "app" },
      });
    }
    return res;
  });

  app.post<{ Params: { id: string } }>("/api/drive/connections/:id/test", async (req) => {
    const { user } = requireUser(req);
    connectLimit(req);
    return { connection: await drive.test(user, parse(idParam, req.params.id)) };
  });

  app.patch<{ Params: { id: string } }>("/api/drive/connections/:id", async (req) => {
    const { user } = requireUser(req);
    const body = parse(RenameDriveConnectionRequest, req.body);
    const id = parse(idParam, req.params.id);
    connectLimit(req);
    const res = drive.rename(user, id, body.label);
    h.audit(req, {
      action: "drive.rename",
      targetUserId: res.ownerUserId,
      details: { byAdmin: res.byAdmin },
    });
    return { connection: res.connection };
  });

  app.delete<{ Params: { id: string } }>("/api/drive/connections/:id", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const res = await drive.disconnect(user, id);
    h.audit(req, {
      action: res.byAdmin ? "drive.disconnect_admin" : "drive.disconnect",
      targetUserId: res.ownerUserId,
      details: {
        revoked: res.revoked,
        libraries: res.affectedLibraries.length,
        grantees: res.affectedGrantees.length,
      },
    });
    return {
      revoked: res.revoked,
      affectedLibraries: res.affectedLibraries,
      affectedGrantees: res.affectedGrantees,
    };
  });

  // Folder browser (owner only; the service answers 404 for anyone else, admins included).
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
    "/api/drive/connections/:id/folders",
    async (req) => {
      const { user } = requireUser(req);
      const id = parse(idParam, req.params.id);
      const q = parse(
        z.object({
          parent: z.string().max(200), // strictly validated in the service (drive_folder_invalid)
          pageToken: z.string().min(1).max(2048).optional(),
        }),
        req.query,
      );
      const r = h.svc.rateLimiters.driveBrowse.hit(user.id);
      if (!r.allowed) h.refuse(req, "drive_browse", r.retryAfterSec);
      return drive.browseFolders(user, id, q);
    },
  );

  app.post("/api/drive/folders/check", async (req) => {
    const body = parse(
      z.object({ connectionId: idParam, folder: z.string().min(1).max(2048) }),
      req.body,
    );
    const { user } = requireUser(req);
    connectLimit(req);
    return drive.checkFolder(user, body);
  });

  const libs = () => {
    if (!drive.libraries) {
      throw new HttpError(409, "drive_disabled", "Google Drive is turned off on this server.");
    }
    return drive.libraries;
  };

  app.get<{ Params: { id: string } }>("/api/libraries/:id/drive", async (req) =>
    libs().view(requireUser(req).user, parse(idParam, req.params.id)),
  );

  // Deleting a Drive library removes rows and caches only; nothing in Drive is touched. When the
  // uploads service is mounted, its DELETE /api/libraries/:id owns the route and delegates here.
  if (opts.libraryDelete) {
    app.delete<{ Params: { id: string } }>("/api/libraries/:id", async (req, reply) => {
      const { user } = requireUser(req);
      const lib = libs().delete(user, parse(idParam, req.params.id));
      h.audit(req, {
        action: "library.delete",
        details: { libraryId: lib.id, storageType: "gdrive" },
      });
      return reply.code(204).send();
    });
  }

  // --- sharing (PHASE6-SPEC 6a.12): the owner of a Drive library shares it with users by exact username.
  // Listener role only; `canUpload` needs SB_DRIVE_ALLOW_SHARED_UPLOADS. Server admins may use these too.

  const sharedLibrary = (userId: string, isAdmin: boolean, id: string) => {
    const lib = h.svc.libraries.get(id);
    if (!lib || lib.storageType !== "gdrive" || (lib.ownerUserId !== userId && !isAdmin)) {
      throw notFound("library"); // nobody else learns a Drive library exists
    }
    return lib;
  };
  const shareLimit = (req: Parameters<typeof requireUser>[0]) => {
    const { user } = requireUser(req);
    const r = h.svc.rateLimiters.driveShare.hit(user.id);
    if (!r.allowed) h.refuse(req, "drive_share", r.retryAfterSec);
  };

  app.get<{ Params: { id: string } }>("/api/libraries/:id/grants", async (req) => {
    const { user } = requireUser(req);
    const lib = sharedLibrary(user.id, user.isAdmin, parse(idParam, req.params.id));
    const grants = h.svc.libraries
      .listGrants(lib.id)
      .filter((g) => g.userId !== lib.ownerUserId)
      .map((g) => ({
        userId: g.userId,
        username: h.svc.users.getById(g.userId)?.username ?? "",
        role: g.role,
        canDownload: g.canDownload,
        canUpload: g.canUpload,
        createdAt: g.createdAt,
      }));
    return { grants, allowSharedUploads: drive.config.allowSharedUploads };
  });

  // The path segment is the grantee's exact username: an owner cannot browse the user list.
  app.put<{ Params: { id: string; userId: string } }>(
    "/api/libraries/:id/grants/:userId",
    async (req) => {
      const { user } = requireUser(req);
      const lib = sharedLibrary(user.id, user.isAdmin, parse(idParam, req.params.id));
      // Switching `can_use_drive` off stops new Drive activity by that user: no new shares either.
      if (!drive.canConnect(user)) {
        throw new HttpError(
          403,
          "drive_not_allowed",
          "An administrator has not enabled Google Drive for your account.",
        );
      }
      const body = parse(
        z.object({
          canDownload: z.boolean().default(true),
          canUpload: z.boolean().default(false),
        }),
        req.body,
      );
      shareLimit(req);
      const target = h.svc.users.findByUsername(
        parse(z.string().min(1).max(100), req.params.userId),
      );
      if (!target || target.disabledAt !== null) {
        throw new HttpError(404, "user_not_found", "No user has that exact username.");
      }
      if (target.id === lib.ownerUserId) {
        throw new HttpError(400, "invalid_request", "The owner already has access.");
      }
      if (body.canUpload && !drive.config.allowSharedUploads) {
        throw new HttpError(
          409,
          "drive_shared_uploads_disabled",
          "Shared uploads are turned off on this server.",
        );
      }
      const grant = h.svc.libraries.setGrant({
        libraryId: lib.id,
        userId: target.id,
        role: "listener", // an owner cannot make anyone a library admin
        canDownload: body.canDownload,
        canUpload: body.canUpload,
        grantedBy: user.id,
      });
      h.audit(req, {
        action: "drive.share",
        targetUserId: target.id,
        details: { libraryId: lib.id, userId: target.id },
      });
      return {
        grant: {
          userId: target.id,
          username: target.username,
          role: grant.role,
          canDownload: grant.canDownload,
          canUpload: grant.canUpload,
          createdAt: grant.createdAt,
        },
      };
    },
  );

  app.delete<{ Params: { id: string; userId: string } }>(
    "/api/libraries/:id/grants/:userId",
    async (req) => {
      const { user } = requireUser(req);
      const lib = sharedLibrary(user.id, user.isAdmin, parse(idParam, req.params.id));
      const userId = parse(idParam, req.params.userId);
      if (userId === lib.ownerUserId) {
        throw new HttpError(400, "invalid_request", "The owner always has access.");
      }
      if (!h.svc.libraries.removeGrant(lib.id, userId)) throw notFound("grant", "grant_not_found");
      h.audit(req, {
        action: "drive.unshare",
        targetUserId: userId,
        details: { libraryId: lib.id, userId },
      });
      return { ok: true };
    },
  );

  // The browser returns from Google here (a top-level GET).
  // Public: the state is the credential (see `DriveService.callback`). The native app finishes the
  // flow in a browser tab that has no session, so its grant waits for `/confirm`; a web flow still
  // needs the owner's cookie session, and a session of another user is refused.
  app.get("/api/drive/oauth/callback", { config: { public: true } }, async (req, reply) => {
    const r = h.svc.rateLimiters.driveCallback.hit(h.clientIp(req));
    if (!r.allowed) h.refuse(req, "drive_callback", r.retryAfterSec);
    const q = parse(
      z.object({
        code: z.string().max(4096).optional(),
        state: z.string().max(512).optional(),
        error: z.string().max(200).optional(),
      }),
      req.query,
    );
    if (!drive.config.enabled) {
      throw new HttpError(409, "drive_disabled", "Google Drive is turned off on this server.");
    }
    const policy = h.config.auth.requireTotp;
    const res = await drive
      .callback(
        {
          sessionUserId: req.auth?.user.id ?? null,
          // What the session gate checks for other routes: no TOTP-policy holdback, no pending session.
          userAllowed: (u) =>
            !(u.totpEnabledAt === null && totpRequired(u, policy)) &&
            !(req.auth?.session.mfaPending ?? false),
        },
        q,
      )
      .catch((e: unknown) => {
        throw driveHttpError(e);
      });
    // Only our own ids and fixed codes go into the redirect: never Google's code, the state or a
    // token. The one exception is an app flow's confirm code: useless without the owner's session.
    const params = new URLSearchParams({ connection: res.connectionId, result: res.result });
    if (res.result === "pending") {
      params.set("confirm", res.confirmCode);
    } else if (res.result === "ok") {
      h.audit(req, {
        action: res.reconnected ? "drive.reconnect" : "drive.connect",
        actorUserId: res.userId,
        details: { replacedAccount: res.replacedAccount, client: res.client },
      });
    } else {
      params.set("reason", res.reason);
      if (res.result === "error") {
        h.audit(req, {
          action: "drive.credential_failed",
          actorUserId: res.userId,
          details: { reason: res.reason, client: res.client },
        });
      }
    }
    const appLinks = (h.deps.config.androidCertSha256?.length ?? 0) > 0 && h.config.publicUrl;
    const appTarget = appLinks ? `${h.config.publicUrl}${APP_LINK_PATH}` : APP_CONNECT_URL;
    const target = res.client === "app" ? appTarget : CONNECT_PAGE;
    return reply.redirect(`${target}?${params.toString()}`, 302);
  });
}
