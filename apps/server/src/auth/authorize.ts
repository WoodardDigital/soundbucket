import type { FastifyRequest } from "fastify";
import type { LibraryRole } from "../db/schema.js";
import { forbidden, notFound, unauthorized } from "../http/errors.js";
import type { AuthContext } from "../http/session.js";
import { type LibrariesService, roleAtLeast } from "./libraries.js";

/**
 * The signed-in user of this request. The session hook already answers 401 for every
 * non-public route, so this is also the typed accessor handlers use.
 */
export function requireUser(request: FastifyRequest): AuthContext {
  if (!request.auth) throw unauthorized();
  return request.auth;
}

/** Server administrators only (401 when signed out, 403 for everyone else). */
export function requireAdmin(request: FastifyRequest): AuthContext {
  const auth = requireUser(request);
  if (!auth.user.isAdmin) throw forbidden("administrator access required", "admin_required");
  return auth;
}

export interface LibraryAccess {
  auth: AuthContext;
  role: LibraryRole;
}

export interface Authorizer {
  /**
   * At least `min` on the library. Server admins count as `library_admin` everywhere. Someone
   * with no access at all gets 404 (the library's existence is not revealed); a listener asking
   * for `library_admin` gets 403. Library admins can manage library content but never grants.
   */
  requireLibraryRole(request: FastifyRequest, libraryId: string, min: LibraryRole): LibraryAccess;
  /** Ids of every library the user may see (all of them for an active server admin). */
  accessibleLibraryIds(userId: string): string[];
}

export function createAuthorizer(libraries: LibrariesService): Authorizer {
  return {
    requireLibraryRole(request, libraryId, min) {
      const auth = requireUser(request);
      // The session hook loaded this user (fresh, this request): no need to read it again.
      const role = libraries.roleForUser(auth.user, libraryId);
      if (role === null) throw notFound("library", "library_not_found");
      if (!roleAtLeast(role, min)) {
        throw forbidden("insufficient library role");
      }
      return { auth, role };
    },
    accessibleLibraryIds: (userId) => libraries.accessibleLibraryIds(userId),
  };
}

declare module "fastify" {
  interface FastifyInstance {
    /** Library authorization helpers for phase 2 routes. Set when auth is enabled. */
    authorizer: Authorizer;
  }
}
