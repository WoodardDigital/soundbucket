import { ScanRequest } from "@soundbucket/api";
import { z } from "zod";
import { isScannable } from "../../db/schema.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import type { MediaHttpDeps } from "../media.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(100);
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(10) });

export function scanRoutes(app: HttpApp, h: HttpContext, m: MediaHttpDeps): void {
  const { svc } = h;

  app.post<{ Params: { id: string } }>("/api/libraries/:id/scan", async (req, reply) => {
    const id = parse(idParam, req.params.id);
    // Library admin or server admin; no access at all is a 404, a listener gets 403.
    app.authorizer.requireLibraryRole(req, id, "library_admin");
    const body = parse(ScanRequest, req.body ?? {});
    const library = svc.libraries.get(id);
    if (!library) throw notFound("library", "library_not_found");
    if (!isScannable(library.kind)) {
      throw new HttpError(
        400,
        "unsupported_library_kind",
        "only audiobook, sermon and music libraries can be scanned",
      );
    }
    if (library.storageType === "gdrive") {
      // A manual Drive rescan costs Google calls: 6 per hour per library.
      const r = svc.rateLimiters.driveScan.hit(library.id);
      if (!r.allowed) h.refuse(req, "drive_scan", r.retryAfterSec);
    }
    const res = m.scans.start(library, { trigger: "manual", full: body.full, force: body.force });
    h.audit(req, {
      action: "library.scan",
      details: {
        libraryId: id,
        runId: res.run.id,
        full: body.full ?? false,
        force: body.force ?? false,
        alreadyRunning: res.alreadyRunning,
      },
    });
    return reply.code(202).send(res);
  });

  app.get<{ Params: { id: string } }>("/api/libraries/:id/scans", async (req) => {
    const id = parse(idParam, req.params.id);
    app.authorizer.requireLibraryRole(req, id, "library_admin");
    const q = parse(listQuery, req.query);
    // `purgeHolds`: large missing batches held for an admin (additive field).
    return { runs: m.scans.list(id, q.limit), purgeHolds: m.scans.purgeHolds(id) };
  });

  // Hold decisions: release = the next scan purges the held files; cancel = keep them.
  for (const action of ["release", "cancel"] as const) {
    app.post<{ Params: { id: string } }>(`/api/libraries/:id/scan-hold/${action}`, async (req) => {
      const id = parse(idParam, req.params.id);
      app.authorizer.requireLibraryRole(req, id, "library_admin");
      if (!svc.libraries.get(id)) throw notFound("library", "library_not_found");
      const files =
        action === "release" ? m.scans.releasePurgeHold(id) : m.scans.cancelPurgeHold(id);
      h.audit(req, {
        action: "library.scan",
        details: { libraryId: id, purgeHold: action, files },
      });
      return { files, purgeHolds: m.scans.purgeHolds(id) };
    });
  }

  app.get<{ Params: { id: string; runId: string } }>(
    "/api/libraries/:id/scans/:runId",
    async (req) => {
      const id = parse(idParam, req.params.id);
      app.authorizer.requireLibraryRole(req, id, "library_admin");
      const run = m.scans.get(id, parse(idParam, req.params.runId));
      if (!run) throw notFound("scan run", "scan_not_found");
      return run;
    },
  );
}
