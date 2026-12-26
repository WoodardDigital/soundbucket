import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import type { DriveService } from "../../drive/index.js";
import type { UploadsService } from "../../uploads/index.js";
import type { HttpContext } from "../context.js";
import { HttpError, parse } from "../errors.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(64);
const PurgeRequest = z.object({ confirmName: z.string().max(500).optional() });

/**
 * The delete prompt's routes: what a delete would do, remove-only delete for owners, and purge
 * (delete the files too) with pollable progress. Server admins may act on any library, an owner on
 * their own; anyone else gets 404 (403 only for someone who already sees the library).
 */
export function libraryPurgeRoutes(
  app: HttpApp,
  h: HttpContext,
  uploads: UploadsService,
  drive?: DriveService,
): void {
  const { svc } = h;

  app.get<{ Params: { id: string } }>("/api/libraries/:id/removal", async (req) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    const info = uploads.purge.describe(user, id);
    return { ...info, warnings: uploads.deleteWarnings(id) };
  });

  // Remove from SoundBucket: database rows only, bucket objects are never touched.
  app.delete<{ Params: { id: string } }>("/api/libraries/:id", async (req, reply) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    // Drive libraries: rows and caches only, nothing in Drive is touched (PHASE6-SPEC 6a.12).
    if (svc.libraries.get(id)?.storageType === "gdrive") {
      if (!drive?.libraries) {
        throw new HttpError(409, "drive_disabled", "Google Drive is turned off on this server.");
      }
      const dl = drive.libraries.delete(user, id);
      h.audit(req, {
        action: "library.delete",
        details: { libraryId: dl.id, storageType: "gdrive" },
      });
      return reply.code(204).send();
    }
    const lib = uploads.purge.authorize(user, id);
    if (uploads.purge.isRunning(id))
      throw new HttpError(409, "purge_in_progress", "A purge is running.");
    const warnings = uploads.deleteWarnings(id);
    svc.libraries.delete(id);
    h.audit(req, {
      action: "library.delete",
      details: { libraryId: id, name: lib.name, userOwned: lib.ownerUserId !== null },
    });
    return warnings.length > 0 ? { ok: true, warnings } : { ok: true };
  });

  // Delete the files too: 202 and a job to poll.
  app.post<{ Params: { id: string } }>("/api/libraries/:id/purge", async (req, reply) => {
    const { user } = requireUser(req);
    const id = parse(idParam, req.params.id);
    // Optional for now (the released Android app sends no body): a client that sends the name it
    // showed the user has it checked against the library's current name. Required in a later release.
    const body = parse(PurgeRequest, req.body ?? {});
    if (body.confirmName !== undefined) {
      const lib = uploads.purge.authorize(user, id);
      if (body.confirmName !== lib.name) {
        throw new HttpError(
          400,
          "confirm_name_mismatch",
          "confirmName does not match the library's current name",
        );
      }
    }
    return reply.code(202).send({ purge: uploads.purge.start(user, id) });
  });

  app.get<{ Params: { jobId: string } }>("/api/library-purges/:jobId", async (req) => {
    const { user } = requireUser(req);
    return { purge: uploads.purge.job(user, parse(idParam, req.params.jobId)) };
  });
}
