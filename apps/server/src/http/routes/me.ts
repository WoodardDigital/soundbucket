import { type UserPreferences, UserPreferencesPatch } from "@soundbucket/api";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { DecryptError } from "../../auth/crypto.js";
import { hashPassword, validatePassword, verifyPassword } from "../../auth/password.js";
import type { Session, User } from "../../db/schema.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import { type HttpApp, totpRequired } from "../session.js";

const passwordField = z.string().min(1).max(1024);

const sessionView = (s: Session, currentId: string) => ({
  id: s.id,
  kind: s.kind,
  deviceName: s.deviceName,
  userAgent: s.userAgent,
  ip: s.ip,
  createdAt: s.createdAt,
  lastSeenAt: s.lastSeenAt,
  idleExpiresAt: s.idleExpiresAt,
  absoluteExpiresAt: s.absoluteExpiresAt,
  current: s.id === currentId,
});

const LIBRARY_PREF_KIND = { booksLibrary: "book", musicLibrary: "music" } as const;

/**
 * The stored default views as the client sees them. A library that is gone, of the wrong kind or no
 * longer accessible reads as `null` (All libraries); unparseable JSON reads as nothing chosen.
 */
export function readPreferences(
  raw: string | null,
  accessible: Map<string, string>,
): UserPreferences {
  if (!raw) return {};
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return {};
  }
  const parsed = UserPreferencesPatch.safeParse(stored);
  if (!parsed.success) return {};
  const out: UserPreferences = parsed.data;
  for (const [key, kind] of Object.entries(LIBRARY_PREF_KIND) as [
    keyof typeof LIBRARY_PREF_KIND,
    string,
  ][]) {
    const id = out[key];
    if (typeof id === "string" && accessible.get(id) !== kind) out[key] = null;
  }
  return out;
}

export function meRoutes(app: HttpApp, h: HttpContext): void {
  const { svc, config } = h;

  /** Re-check the password of a signed-in user for a sensitive action (rate limited on failure). */
  async function confirmPassword(
    req: Parameters<typeof requireUser>[0],
    plain: string,
  ): Promise<ReturnType<HttpContext["sensitive"]>> {
    const { user } = requireUser(req);
    const guard = h.sensitive(req, user.id);
    guard.fail(); // reserved before the async verify, so parallel guesses are all counted
    if (!(await verifyPassword(plain, user.passwordHash))) {
      throw new HttpError(403, "invalid_credentials", "password is incorrect");
    }
    guard.undo();
    return guard;
  }

  const accessibleKinds = (user: User): Map<string, string> =>
    new Map(svc.libraries.listAccessible(user.id).map((a) => [a.library.id, a.library.kind]));

  app.get("/api/me", async (req) => {
    const { user, session } = requireUser(req);
    const mfaSetupRequired =
      user.totpEnabledAt === null &&
      (session.mfaPending || totpRequired(user, config.auth.requireTotp));
    const up = h.deps.uploads;
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      isAdmin: user.isAdmin,
      totpEnabled: user.totpEnabledAt !== null,
      mfaSetupRequired,
      // The server's play threshold (SB_PLAY_MIN_SECONDS), so clients skip plays it would refuse.
      playMinSeconds: config.plays.minSeconds,
      // A restricted session sees no libraries until TOTP is set up.
      libraries: mfaSetupRequired
        ? []
        : svc.libraries.listAccessible(user.id).map((a) => ({
            id: a.library.id,
            name: a.library.name,
            kind: a.library.kind,
            bookLayout: a.library.bookLayout,
            role: a.role,
            canDownload: a.canDownload,
            canUpload: a.canUpload,
            owned: a.library.ownerUserId === user.id,
          })),
      preferences: readPreferences(
        user.preferences,
        mfaSetupRequired ? new Map() : accessibleKinds(user),
      ),
      ...(h.deps.drive ? { drive: h.deps.drive.meView(user) } : {}),
      ...(up
        ? { quota: mfaSetupRequired ? null : up.quotaView(user), uploads: up.availability(user) }
        : {}),
    };
  });

  app.patch("/api/me/preferences", async (req) => {
    const patch = parse(UserPreferencesPatch, req.body);
    const { user } = requireUser(req);
    const kinds = accessibleKinds(user);
    for (const [key, kind] of Object.entries(LIBRARY_PREF_KIND) as [
      keyof typeof LIBRARY_PREF_KIND,
      string,
    ][]) {
      const id = patch[key];
      if (typeof id !== "string") continue;
      const actual = kinds.get(id);
      if (actual === undefined) {
        throw new HttpError(400, "invalid_library", `${key}: no such library`);
      }
      if (actual !== kind) {
        throw new HttpError(400, "invalid_library_kind", `${key} must be a ${kind} library`);
      }
    }
    // Merge onto what is stored (raw, so one unreachable library does not clear the others).
    let current: UserPreferences = {};
    try {
      const parsed = UserPreferencesPatch.safeParse(JSON.parse(user.preferences ?? "{}"));
      if (parsed.success) current = parsed.data;
    } catch {
      // unreadable: start over
    }
    const next: UserPreferences = { ...current, ...patch };
    svc.users.setPreferences(user.id, JSON.stringify(next));
    return { preferences: readPreferences(JSON.stringify(next), kinds) };
  });

  app.post("/api/me/password", async (req) => {
    const body = parse(
      z.object({ currentPassword: passwordField, newPassword: passwordField }),
      req.body,
    );
    const { user, session } = requireUser(req);
    const guard = await confirmPassword(req, body.currentPassword);
    const bad = validatePassword(body.newPassword, user.username);
    if (bad) throw new HttpError(400, "invalid_password", bad);
    svc.users.setPassword(user.id, await hashPassword(body.newPassword), { except: session.id });
    guard.ok();
    h.audit(req, { action: "password.change", targetUserId: user.id });
    return { ok: true };
  });

  // --- TOTP ------------------------------------------------------------------------------------

  app.post("/api/me/totp/begin", async (req) => {
    const body = parse(z.object({ password: passwordField }), req.body);
    const { user } = requireUser(req);
    if (user.totpEnabledAt !== null) {
      throw new HttpError(
        409,
        "totp_already_enabled",
        "two-factor authentication is already on; disable it first",
      );
    }
    // Same for every session state, including one restricted to forced enrolment.
    const guard = await confirmPassword(req, body.password);
    const res = svc.mfa.beginEnrolment(user.id);
    guard.ok();
    h.audit(req, { action: "totp.begin", targetUserId: user.id });
    return res;
  });

  app.post("/api/me/totp/confirm", async (req) => {
    const { code } = parse(z.object({ code: z.string().min(1).max(32) }), req.body);
    const { user, session } = requireUser(req);
    const guard = h.sensitive(req, user.id);
    const totpGuard = h.totpAccount(req, user.id);
    let res: ReturnType<typeof svc.mfa.confirmEnrolment>;
    try {
      res = svc.mfa.confirmEnrolment(user.id, code, session.id);
    } catch (err) {
      if (!(err instanceof DecryptError)) throw err;
      h.logger.error(
        { userId: user.id },
        "TOTP secret cannot be decrypted — SB_SECRET_KEY differs from the one used when it was enrolled",
      );
      throw new HttpError(409, "no_pending_enrolment", "start again with /api/me/totp/begin");
    }
    if (!res.ok) {
      if (res.reason === "no_pending") {
        throw new HttpError(409, "no_pending_enrolment", "start with /api/me/totp/begin first");
      }
      guard.fail();
      totpGuard.fail();
      throw new HttpError(400, "invalid_code", "invalid code");
    }
    guard.ok();
    h.audit(req, { action: "totp.enrol", targetUserId: user.id });
    return { recoveryCodes: res.recoveryCodes };
  });

  app.post("/api/me/totp/disable", async (req) => {
    const body = parse(
      z.object({ password: passwordField, code: z.string().min(1).max(32) }),
      req.body,
    );
    const { user } = requireUser(req);
    if (totpRequired(user, config.auth.requireTotp)) {
      throw new HttpError(403, "totp_required", "policy requires two-factor authentication");
    }
    if (user.totpEnabledAt === null) {
      throw new HttpError(409, "totp_not_enabled", "two-factor authentication is not enabled");
    }
    const totpGuard = h.totpAccount(req, user.id); // refuse before spending an argon2 verify
    const guard = await confirmPassword(req, body.password);
    let ok = false;
    try {
      ok = svc.mfa.verifyCode(user.id, body.code);
    } catch (err) {
      if (!(err instanceof DecryptError)) throw err;
      h.logger.error(
        { userId: user.id },
        "TOTP secret cannot be decrypted — SB_SECRET_KEY differs from the one used when it was enrolled",
      );
    }
    if (!ok) {
      guard.fail();
      totpGuard.fail();
      throw new HttpError(403, "invalid_code", "invalid code");
    }
    svc.mfa.disable(user.id);
    guard.ok();
    h.audit(req, { action: "totp.disable", targetUserId: user.id });
    return { ok: true };
  });

  app.post("/api/me/recovery-codes", async (req) => {
    const body = parse(z.object({ password: passwordField }), req.body);
    const { user } = requireUser(req);
    if (user.totpEnabledAt === null) {
      throw new HttpError(409, "totp_not_enabled", "two-factor authentication is not enabled");
    }
    const guard = await confirmPassword(req, body.password);
    const recoveryCodes = svc.mfa.regenerateRecoveryCodes(user.id);
    guard.ok();
    h.audit(req, { action: "recovery.regenerate", targetUserId: user.id });
    return { recoveryCodes };
  });

  // --- sessions --------------------------------------------------------------------------------

  app.get("/api/me/sessions", async (req) => {
    const { user, session } = requireUser(req);
    return { sessions: svc.sessions.listForUser(user.id).map((s) => sessionView(s, session.id)) };
  });

  app.delete<{ Params: { id: string } }>("/api/me/sessions/:id", async (req, reply) => {
    const { user, session } = requireUser(req);
    // Only your own sessions; someone else's id looks exactly like a missing one.
    if (!svc.sessions.revokeOwn(user.id, req.params.id))
      throw notFound("session", "session_not_found");
    h.audit(req, {
      action: "session.revoke",
      targetUserId: user.id,
      details: { sessionId: req.params.id },
    });
    if (req.params.id === session.id) h.clearCookie(reply);
    return { ok: true };
  });
}
