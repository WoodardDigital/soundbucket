import { PasskeyProof } from "@soundbucket/api";
import { z } from "zod";
import { AUDIT_ACTIONS } from "../../auth/audit.js";
import { requireAdmin } from "../../auth/authorize.js";
import { parseGrants } from "../../auth/invites.js";
import { hashPassword, validatePassword } from "../../auth/password.js";
import { passkeysRemaining, proofFromBody, requireStepUp } from "../../auth/step-up.js";
import { normalizeUsername } from "../../auth/users.js";
import {
  BOOK_LAYOUTS,
  LIBRARY_KINDS,
  LIBRARY_ROLES,
  type Library,
  MUSIC_REQUEST_MODES,
} from "../../db/schema.js";
import { adminUserView, type HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import { prefixWarnings } from "../prefix-warnings.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(64);
const password = z.string().min(1).max(1024);
const displayName = z.string().trim().max(100);
const hasControlChar = (s: string): boolean =>
  [...s].some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
  });
/** Private admin-only name: 1–64 chars after trimming, no control characters; null or "" clears. */
const adminLabel = z
  .string()
  .trim()
  .max(64)
  .refine((s) => !hasControlChar(s), { message: "must not contain control characters" })
  .nullable()
  .transform((s) => (s === "" ? null : s));
/** Phase 6 cap on owned Drive libraries; `null` = the server default. */
const driveLimit = z.number().int().min(0).max(50).nullable();
/** Phase 7: per-day album request override; `null` = SB_LIDARR_REQUESTS_PER_DAY. */
const requestsPerDay = z.number().int().min(0).max(10_000).nullable();
/**
 * Step-up fields: the caller's own password and, when their account has 2FA, a current code; or a
 * passkey proof in place of both. Required (by the handler) for resets, admin promotion and admin
 * invites; see `requireStepUp`.
 */
const stepUpFields = {
  currentPassword: password.optional(),
  totpCode: z.string().min(1).max(32).optional(),
  passkey: PasskeyProof.optional(),
};
const stepUpBody = z.object(stepUpFields);
const STEP_UP_KEYS = new Set(Object.keys(stepUpFields));

const libraryView = (l: Library, owner: { id: string; username: string } | null = null) => ({
  id: l.id,
  name: l.name,
  kind: l.kind,
  bookLayout: l.bookLayout,
  prefix: l.prefix,
  owner,
  createdAt: l.createdAt,
  updatedAt: l.updatedAt,
});

export function adminRoutes(app: HttpApp, h: HttpContext): void {
  const { svc, deps } = h;

  // Every /api/admin/* route is for server admins only. The session hook enforces that by URL
  // pattern before body parsing, so a new route here cannot forget it; `requireAdmin` in a
  // handler is just the typed accessor.

  const mustUser = (id: string) => {
    const u = svc.users.getById(id);
    if (!u) throw notFound("user", "user_not_found");
    return u;
  };

  const warningsFor = (prefix: string) => prefixWarnings(deps.media, prefix);

  // --- users -----------------------------------------------------------------------------------

  /** `passkeyCounts` from one grouped query for lists; a single user is counted on its own. */
  const userView = (u: Parameters<typeof adminUserView>[0], passkeyCounts?: Map<string, number>) =>
    adminUserView(
      u,
      deps.uploads?.userUsage(u.id),
      passkeyCounts ? (passkeyCounts.get(u.id) ?? 0) : svc.passkeys.countForUser(u.id),
    );

  // Per-user bandwidth (server admins only, like every /api/admin/* route).
  if (deps.usage) {
    const usage = deps.usage;
    app.get("/api/admin/usage", async (req) => {
      requireAdmin(req);
      return usage.report();
    });
  }

  app.get("/api/admin/users", async () => {
    const counts = svc.passkeys.countsByUser();
    return { users: svc.users.list().map((u) => userView(u, counts)) };
  });

  app.post("/api/admin/users", async (req, reply) => {
    const body = parse(
      z.object({
        username: z.string().min(1).max(64),
        password,
        displayName: displayName.optional(),
        isAdmin: z.boolean().optional(),
        canUseDrive: z.boolean().optional(),
        maxDriveLibraries: driveLimit.optional(),
        musicRequests: z.enum(MUSIC_REQUEST_MODES).optional(),
        musicRequestsPerDay: requestsPerDay.optional(),
        ...stepUpFields,
      }),
      req.body,
    );
    const bad = validatePassword(body.password, normalizeUsername(body.username));
    if (bad) throw new HttpError(400, "invalid_password", bad);
    if (body.isAdmin === true) {
      await requireStepUp(
        h,
        req,
        requireAdmin(req).user,
        proofFromBody(body),
        "admin.create_admin",
      );
    }
    const user = svc.users.create({
      username: body.username,
      passwordHash: await hashPassword(body.password),
      displayName: body.displayName,
      isAdmin: body.isAdmin,
      canUseDrive: body.canUseDrive,
      maxDriveLibraries: body.maxDriveLibraries,
      musicRequests: body.musicRequests,
      musicRequestsPerDay: body.musicRequestsPerDay,
    });
    h.audit(req, {
      action: "user.create",
      targetUserId: user.id,
      details: {
        via: "admin",
        isAdmin: user.isAdmin,
        ...(body.canUseDrive !== undefined ? { canUseDrive: user.canUseDrive } : {}),
      },
    });
    return reply.code(201).send({ user: userView(user) });
  });

  app.get<{ Params: { id: string } }>("/api/admin/users/:id", async (req) => ({
    user: userView(mustUser(parse(idParam, req.params.id))),
  }));

  app.patch<{ Params: { id: string } }>("/api/admin/users/:id", async (req) => {
    const id = parse(idParam, req.params.id);
    const body = parse(
      z
        .object({
          displayName: displayName.nullable().optional(),
          adminLabel: adminLabel.optional(),
          isAdmin: z.boolean().optional(),
          disabled: z.boolean().optional(),
          canUseDrive: z.boolean().optional(),
          maxDriveLibraries: driveLimit.optional(),
          musicRequests: z.enum(MUSIC_REQUEST_MODES).optional(),
          musicRequestsPerDay: requestsPerDay.optional(),
          maxLibraries: z.number().int().min(0).max(1000).optional(),
          maxStorageBytes: z
            .number()
            .int()
            .min(0)
            .max(2 ** 50)
            .optional(),
          ...stepUpFields,
        })
        // Step-up fields (a passkey proof included) are not changes on their own.
        .refine((b) => Object.keys(b).some((k) => !STEP_UP_KEYS.has(k)), {
          message: "nothing to change",
        }),
      req.body,
    );
    const before = mustUser(id);
    if (body.isAdmin === true && !before.isAdmin) {
      await requireStepUp(h, req, requireAdmin(req).user, proofFromBody(body), "admin.promote");
    }
    // One transaction: a refused change (last admin) leaves nothing applied. Audit rows are
    // written after it commits.
    const audits: Parameters<typeof h.audit>[1][] = [];
    const user = svc.transaction(() => {
      let user = before;
      if ((body.maxLibraries !== undefined || body.maxStorageBytes !== undefined) && deps.uploads) {
        const res = deps.uploads.setAllowances(id, {
          maxLibraries: body.maxLibraries,
          maxStorageBytes: body.maxStorageBytes,
        });
        user = res.user;
        audits.push({
          action: "user.update",
          targetUserId: id,
          details: {
            ...(body.maxLibraries !== undefined
              ? { maxLibraries: { from: res.before.maxLibraries, to: user.maxLibraries } }
              : {}),
            ...(body.maxStorageBytes !== undefined
              ? {
                  maxStorageBytes: { from: res.before.maxStorageBytes, to: user.maxStorageBytes },
                }
              : {}),
          },
        });
      }
      if (body.disabled === true && before.disabledAt === null) {
        user = svc.users.disable(id);
        audits.push({ action: "user.disable", targetUserId: id });
      } else if (body.disabled === false && before.disabledAt !== null) {
        user = svc.users.enable(id);
        audits.push({ action: "user.enable", targetUserId: id });
      }
      if (body.musicRequests !== undefined || body.musicRequestsPerDay !== undefined) {
        user = svc.users.update(id, {
          musicRequests: body.musicRequests,
          musicRequestsPerDay: body.musicRequestsPerDay,
        });
        audits.push({
          action: "user.music_requests",
          targetUserId: id,
          details: {
            ...(body.musicRequests !== undefined
              ? { musicRequests: { from: before.musicRequests, to: user.musicRequests } }
              : {}),
            ...(body.musicRequestsPerDay !== undefined
              ? {
                  musicRequestsPerDay: {
                    from: before.musicRequestsPerDay,
                    to: user.musicRequestsPerDay,
                  },
                }
              : {}),
          },
        });
      }
      if (
        body.displayName !== undefined ||
        body.adminLabel !== undefined ||
        body.isAdmin !== undefined ||
        body.canUseDrive !== undefined ||
        body.maxDriveLibraries !== undefined
      ) {
        user = svc.users.update(id, {
          displayName: body.displayName,
          adminLabel: body.adminLabel,
          isAdmin: body.isAdmin,
          canUseDrive: body.canUseDrive,
          maxDriveLibraries: body.maxDriveLibraries,
        });
        audits.push({
          action: "user.update",
          targetUserId: id,
          details: {
            ...(body.canUseDrive !== undefined
              ? { canUseDrive: { from: before.canUseDrive, to: user.canUseDrive } }
              : {}),
            ...(body.maxDriveLibraries !== undefined
              ? {
                  maxDriveLibraries: {
                    from: before.maxDriveLibraries,
                    to: user.maxDriveLibraries,
                  },
                }
              : {}),
            ...(body.displayName !== undefined ? { displayName: user.displayName } : {}),
            ...(body.adminLabel !== undefined
              ? { adminLabel: { from: before.adminLabel, to: user.adminLabel } }
              : {}),
            ...(body.isAdmin !== undefined
              ? { isAdmin: user.isAdmin, wasAdmin: before.isAdmin }
              : {}),
          },
        });
      }
      return user;
    });
    for (const a of audits) h.audit(req, a);
    return { user: userView(user) };
  });

  /**
   * Resets of the caller's own account go through /api/me (which asks for the password, and the
   * code to turn 2FA off), never through the admin API.
   */
  const refuseSelf = (callerId: string, targetId: string, what: string) => {
    if (callerId === targetId) {
      throw new HttpError(
        403,
        "self_target_refused",
        `use your own account settings to change your ${what}`,
      );
    }
  };

  app.post<{ Params: { id: string } }>("/api/admin/users/:id/password-reset", async (req) => {
    const target = mustUser(parse(idParam, req.params.id));
    const body = parse(stepUpBody, req.body);
    const caller = requireAdmin(req).user;
    refuseSelf(caller.id, target.id, "password");
    await requireStepUp(h, req, caller, proofFromBody(body), "admin.password_reset");
    const { token, expiresAt } = svc.resets.create({
      userId: target.id,
      createdBy: caller.id,
    });
    h.audit(req, { action: "password.reset.create", targetUserId: target.id });
    const url = h.link(`/reset/${token}`);
    return url ? { url, expiresAt } : { code: token, expiresAt };
  });

  app.post<{ Params: { id: string } }>("/api/admin/users/:id/totp-reset", async (req) => {
    const target = mustUser(parse(idParam, req.params.id));
    const body = parse(stepUpBody, req.body);
    const caller = requireAdmin(req).user;
    refuseSelf(caller.id, target.id, "two-factor sign-in");
    await requireStepUp(h, req, caller, proofFromBody(body), "admin.totp_reset");
    svc.mfa.adminReset(target.id);
    h.audit(req, { action: "totp.reset", targetUserId: target.id });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/admin/users/:id/sessions", async (req) => {
    const target = mustUser(parse(idParam, req.params.id));
    const revoked = svc.sessions.revokeAll(target.id);
    h.audit(req, {
      action: "session.revoke",
      targetUserId: target.id,
      details: { all: true, revoked },
    });
    // Passkeys still sign in after this: say how many, so the admin can review them.
    return { revoked, passkeysRemaining: passkeysRemaining(h, target.id) };
  });

  // --- invites ---------------------------------------------------------------------------------

  const inviteView = (inv: ReturnType<typeof svc.invites.list>[number]) => ({
    id: inv.invite.id,
    status: inv.status,
    createdBy: inv.invite.createdBy,
    createdAt: inv.invite.createdAt,
    expiresAt: inv.invite.expiresAt,
    maxUses: inv.invite.maxUses,
    uses: inv.invite.uses,
    makeAdmin: inv.invite.makeAdmin,
    grants: parseGrants(inv.invite).map((g) => ({ ...g, canUpload: g.canUpload ?? false })),
    maxLibraries: inv.invite.maxLibraries,
    maxStorageBytes: inv.invite.maxStorageBytes,
    canUseDrive: inv.invite.canUseDrive,
    maxDriveLibraries: inv.invite.maxDriveLibraries,
    musicRequests: inv.invite.musicRequests,
    musicRequestsPerDay: inv.invite.musicRequestsPerDay,
    note: inv.invite.note,
  });

  app.get("/api/admin/invites", async () => ({ invites: svc.invites.list().map(inviteView) }));

  app.post("/api/admin/invites", async (req, reply) => {
    const body = parse(
      z.object({
        expiresInHours: z
          .number()
          .positive()
          .max(24 * 365)
          .optional(),
        maxUses: z.number().int().min(1).max(1000).optional(),
        makeAdmin: z.boolean().optional(),
        grants: z
          .array(
            z.object({
              libraryId: idParam,
              role: z.enum(LIBRARY_ROLES),
              canDownload: z.boolean().default(true),
              canUpload: z.boolean().default(false),
            }),
          )
          .max(200)
          .refine((gs) => new Set(gs.map((g) => g.libraryId)).size === gs.length, {
            message: "each library may appear only once",
          })
          .optional(),
        maxLibraries: z.number().int().min(0).max(1000).optional(),
        maxStorageBytes: z
          .number()
          .int()
          .min(0)
          .max(2 ** 50)
          .optional(),
        canUseDrive: z.boolean().optional(),
        maxDriveLibraries: driveLimit.optional(),
        musicRequests: z.enum(MUSIC_REQUEST_MODES).optional(),
        musicRequestsPerDay: requestsPerDay.optional(),
        note: z.string().trim().max(200).nullable().optional(),
        ...stepUpFields,
      }),
      req.body,
    );
    const caller = requireAdmin(req).user;
    if (body.makeAdmin === true) {
      await requireStepUp(h, req, caller, proofFromBody(body), "admin.invite_admin");
    }
    const { invite, code } = svc.invites.create({
      createdBy: caller.id,
      expiresInHours: body.expiresInHours,
      maxUses: body.maxUses,
      makeAdmin: body.makeAdmin,
      grants: body.grants,
      maxLibraries: body.maxLibraries,
      maxStorageBytes: body.maxStorageBytes,
      canUseDrive: body.canUseDrive,
      maxDriveLibraries: body.maxDriveLibraries,
      musicRequests: body.musicRequests,
      musicRequestsPerDay: body.musicRequestsPerDay,
      note: body.note,
    });
    h.audit(req, {
      action: "invite.create",
      details: {
        inviteId: invite.id,
        maxUses: invite.maxUses,
        makeAdmin: invite.makeAdmin,
        grants: body.grants?.length ?? 0,
        expiresAt: invite.expiresAt,
      },
    });
    const url = h.link(`/invite/${code}`);
    return reply.code(201).send({
      id: invite.id,
      ...(url ? { url } : { code }),
      expiresAt: invite.expiresAt,
      maxUses: invite.maxUses,
      makeAdmin: invite.makeAdmin,
      grants: parseGrants(invite).map((g) => ({ ...g, canUpload: g.canUpload ?? false })),
      maxLibraries: invite.maxLibraries,
      maxStorageBytes: invite.maxStorageBytes,
      canUseDrive: invite.canUseDrive,
      maxDriveLibraries: invite.maxDriveLibraries,
      musicRequests: invite.musicRequests,
      musicRequestsPerDay: invite.musicRequestsPerDay,
    });
  });

  app.delete<{ Params: { id: string } }>("/api/admin/invites/:id", async (req) => {
    const id = parse(idParam, req.params.id);
    if (!svc.invites.get(id)) throw notFound("invite", "invite_not_found");
    svc.invites.revoke(id);
    h.audit(req, { action: "invite.revoke", details: { inviteId: id } });
    return { ok: true };
  });

  // --- libraries -------------------------------------------------------------------------------

  const libraryBody = z.object({
    name: z.string().min(1).max(200),
    kind: z.enum(LIBRARY_KINDS),
    prefix: z.string().min(1).max(1024),
    bookLayout: z.enum(BOOK_LAYOUTS).optional(),
  });

  const ownerOf = (l: Library) => {
    if (!l.ownerUserId) return null;
    const u = svc.users.getById(l.ownerUserId);
    return u ? { id: u.id, username: u.username } : null;
  };
  const libView = (l: Library, purge = deps.uploads?.purge.states().get(l.id) ?? null) => ({
    ...libraryView(l, ownerOf(l)),
    purge,
  });

  app.get("/api/admin/libraries", async () => {
    const states = deps.uploads?.purge.states();
    return { libraries: svc.libraries.list().map((l) => libView(l, states?.get(l.id) ?? null)) };
  });

  app.post("/api/admin/libraries", async (req, reply) => {
    const body = parse(libraryBody, req.body);
    const library = svc.libraries.create(body);
    h.audit(req, {
      action: "library.create",
      details: {
        libraryId: library.id,
        name: library.name,
        kind: library.kind,
        prefix: library.prefix,
      },
    });
    h.deps.libraryCreated?.(library);
    const warnings = await warningsFor(library.prefix);
    return reply.code(201).send({ library: libView(library), warnings });
  });

  app.patch<{ Params: { id: string } }>("/api/admin/libraries/:id", async (req) => {
    const id = parse(idParam, req.params.id);
    const body = parse(
      libraryBody
        .partial()
        .refine((b) => Object.keys(b).length > 0, { message: "nothing to change" }),
      req.body,
    );
    const library = svc.libraries.update(id, body);
    h.audit(req, {
      action: "library.update",
      details: { libraryId: id, changes: body },
    });
    const warnings = body.prefix !== undefined ? await warningsFor(library.prefix) : [];
    return { library: libView(library), warnings };
  });

  app.delete<{ Params: { id: string } }>("/api/admin/libraries/:id", async (req) => {
    const id = parse(idParam, req.params.id);
    const library = svc.libraries.get(id);
    if (!library) throw notFound("library", "library_not_found");
    if (deps.uploads?.purge.isRunning(id)) {
      throw new HttpError(409, "purge_in_progress", "A purge of this library is running.");
    }
    // Warn about uploaded objects that stay in the bucket and keep counting against their uploaders.
    const warnings = deps.uploads?.deleteWarnings(id) ?? [];
    // Removes the library and its grants only; bucket objects are never touched.
    svc.libraries.delete(id);
    h.audit(req, {
      action: "library.delete",
      details: { libraryId: id, name: library.name, prefix: library.prefix },
    });
    return warnings.length > 0 ? { ok: true, warnings } : { ok: true };
  });

  // --- grants (server admins only: library admins cannot grant) -----------------------------

  const mustLibrary = (id: string) => {
    const l = svc.libraries.get(id);
    if (!l) throw notFound("library", "library_not_found");
    return l;
  };
  const grantView = (g: ReturnType<typeof svc.libraries.listGrants>[number]) => ({
    libraryId: g.libraryId,
    userId: g.userId,
    role: g.role,
    canDownload: g.canDownload,
    canUpload: g.canUpload,
    grantedBy: g.grantedBy,
    createdAt: g.createdAt,
  });

  app.get<{ Params: { id: string } }>("/api/admin/libraries/:id/grants", async (req) => {
    const lib = mustLibrary(parse(idParam, req.params.id));
    return { grants: svc.libraries.listGrants(lib.id).map(grantView) };
  });

  app.get<{ Params: { id: string; userId: string } }>(
    "/api/admin/libraries/:id/grants/:userId",
    async (req) => {
      const lib = mustLibrary(parse(idParam, req.params.id));
      const grant = svc.libraries.getGrant(lib.id, parse(idParam, req.params.userId));
      if (!grant) throw notFound("grant", "grant_not_found");
      return { grant: grantView(grant) };
    },
  );

  app.put<{ Params: { id: string; userId: string } }>(
    "/api/admin/libraries/:id/grants/:userId",
    async (req) => {
      const libraryId = parse(idParam, req.params.id);
      const userId = parse(idParam, req.params.userId);
      const body = parse(
        z.object({
          role: z.enum(LIBRARY_ROLES),
          canDownload: z.boolean().default(true),
          canUpload: z.boolean().default(false),
        }),
        req.body,
      );
      const grant = svc.libraries.setGrant({
        libraryId,
        userId,
        role: body.role,
        canDownload: body.canDownload,
        canUpload: body.canUpload,
        grantedBy: requireAdmin(req).user.id,
      });
      h.audit(req, {
        action: "grant.set",
        targetUserId: userId,
        details: {
          libraryId,
          role: body.role,
          canDownload: body.canDownload,
          canUpload: body.canUpload,
        },
      });
      return { grant: grantView(grant) };
    },
  );

  app.delete<{ Params: { id: string; userId: string } }>(
    "/api/admin/libraries/:id/grants/:userId",
    async (req) => {
      const lib = mustLibrary(parse(idParam, req.params.id));
      const userId = parse(idParam, req.params.userId);
      if (!svc.libraries.removeGrant(lib.id, userId)) throw notFound("grant", "grant_not_found");
      h.audit(req, {
        action: "grant.remove",
        targetUserId: userId,
        details: { libraryId: lib.id },
      });
      return { ok: true };
    },
  );

  // --- audit -----------------------------------------------------------------------------------

  app.get("/api/admin/audit", async (req) => {
    const q = parse(
      z.object({
        limit: z.coerce.number().int().min(1).max(200).default(50),
        before: z.coerce.number().int().min(0).optional(),
        action: z.enum(AUDIT_ACTIONS).optional(),
        targetUserId: idParam.optional(),
      }),
      req.query,
    );
    return svc.audit.list(q);
  });
}
