import type { LibraryKind } from "../db/schema.js";

export type UploadDecision =
  | { ok: true }
  | { ok: false; status: 400 | 401 | 403 | 404; code: string; message: string };

export interface UploadActor {
  isAdmin: boolean;
  disabled: boolean;
}

/**
 * Effective upload right on a library (PHASE5-SPEC 5a.4): an active user who can see the library,
 * which is a book or music library, and who is a server admin, a library admin of it, or holds
 * `can_upload`. Quota is a separate gate. Pure: callers pass what the DB said.
 *
 * @param visible  the user can see the library (grant exists, or the user is an admin)
 * @param grant    the user's grant on the library, if any
 */
export function canUpload(
  user: UploadActor | null,
  library: { kind: LibraryKind } | null,
  visible: boolean,
  grant: { role: "listener" | "library_admin"; canUpload: boolean } | null,
): UploadDecision {
  if (!user || user.disabled) {
    return { ok: false, status: 401, code: "unauthorized", message: "authentication required" };
  }
  if (!library || !visible) {
    return { ok: false, status: 404, code: "library_not_found", message: "library not found" };
  }
  if (library.kind !== "book" && library.kind !== "music") {
    return {
      ok: false,
      status: 400,
      code: "unsupported_library_kind",
      message: "uploads are only supported for book and music libraries",
    };
  }
  if (user.isAdmin || grant?.role === "library_admin" || grant?.canUpload === true) {
    return { ok: true };
  }
  return {
    ok: false,
    status: 403,
    code: "upload_forbidden",
    message: "you may not upload to this library",
  };
}
