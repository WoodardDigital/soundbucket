import { requireUser } from "../../auth/authorize.js";
import type { HttpContext } from "../context.js";
import type { MediaHttpDeps } from "../media.js";
import type { HttpApp } from "../session.js";

/** Library list for users. With phase 2 it also carries `itemCount` and, for admins, `lastScan`. */
export function libraryRoutes(app: HttpApp, h: HttpContext, m?: MediaHttpDeps): void {
  app.get("/api/libraries", async (req) => {
    const { user } = requireUser(req);
    const accessible = h.svc.libraries.listAccessible(user.id);
    const ids = accessible.map((a) => a.library.id);
    const bookCounts = m?.items.itemCounts(ids);
    const albumCounts = m?.music.albumCounts(ids);
    const podcastCounts = m?.podcasts?.queries.podcastCounts(ids);
    const counts = {
      get: (id: string) => bookCounts?.get(id) ?? albumCounts?.get(id) ?? podcastCounts?.get(id),
    };
    // Only libraries the user can access; the bucket prefix is an admin-only detail.
    return {
      libraries: accessible.map((a) => {
        const lib = a.library;
        const drive = lib.storageType === "gdrive";
        const mine = lib.ownerUserId === user.id;
        const owner = drive && lib.ownerUserId ? h.svc.users.getById(lib.ownerUserId) : undefined;
        const base = {
          id: lib.id,
          name: lib.name,
          kind: lib.kind,
          bookLayout: lib.bookLayout,
          role: a.role,
          canDownload: a.canDownload,
          // A grantee's `can_upload` on a Drive library only counts while the server allows shared uploads.
          canUpload:
            drive && !mine && !user.isAdmin
              ? a.canUpload && Boolean(h.deps.drive?.config.allowSharedUploads)
              : a.canUpload,
          owned: mine,
          // Only Drive libraries say so: S3 library responses keep the shape they always had.
          ...(drive
            ? {
                storageType: "gdrive" as const,
                // Private until the owner shares it with someone.
                private: !h.svc.libraries
                  .listGrants(lib.id)
                  .some((g) => g.userId !== lib.ownerUserId),
                sharedBy: mine ? null : (owner?.username ?? null),
                // Server admins see whose library it is; nobody else learns the owner's id.
                ...(user.isAdmin && !mine && owner
                  ? { owner: { id: owner.id, username: owner.username } }
                  : {}),
                // A grantee learns only whether uploading works, never why: the reason would reveal the
                // owner's connection mode and state.
                uploads: (() => {
                  const state = h.deps.uploads?.driveUploadState(lib) ?? {
                    available: false,
                    reason: "drive_disabled",
                  };
                  return mine || user.isAdmin ? state : { available: state.available };
                })(),
              }
            : {}),
        };
        if (!m) return base;
        const itemCount = counts?.get(a.library.id) ?? 0;
        if (a.role !== "library_admin") return { ...base, itemCount };
        const last = m.scans.lastRun(a.library.id);
        return {
          ...base,
          itemCount,
          ...(last
            ? { lastScan: { at: last.finishedAt ?? last.startedAt, status: last.status } }
            : {}),
        };
      }),
    };
  });
}
