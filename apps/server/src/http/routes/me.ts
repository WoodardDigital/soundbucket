import { PasskeyProof, type UserPreferences, UserPreferencesPatch } from "@soundbucket/api";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { DecryptError } from "../../auth/crypto.js";
import { type AccessibleLibrary, parseHiddenLibraries } from "../../auth/libraries.js";
import { MAX_PASSKEYS } from "../../auth/passkeys.js";
import { hashPassword, validatePassword } from "../../auth/password.js";
import {
  hasUsablePasskey,
  passkeysRemaining,
  stepUpRequired,
  verifyPasskeyProof,
} from "../../auth/step-up.js";
import type { Session, User } from "../../db/schema.js";
import type { HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import { type HttpApp, totpRequired } from "../session.js";

const passwordField = z.string().min(1).max(1024);
const codeField = z.string().min(1).max(32);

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
 * longer accessible reads as `null` (All libraries), and so does one the member hid; unparseable JSON
 * reads as nothing chosen. `hiddenLibraries` keeps only ids the member can still reach.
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
  // Hidden ids that are gone or no longer reachable are dropped (they would hide nothing).
  const hidden = new Set((out.hiddenLibraries ?? []).filter((id) => accessible.has(id)));
  if (out.hiddenLibraries !== undefined) out.hiddenLibraries = [...hidden];
  for (const [key, kind] of Object.entries(LIBRARY_PREF_KIND) as [
    keyof typeof LIBRARY_PREF_KIND,
    string,
  ][]) {
    const id = out[key];
    if (typeof id === "string" && (accessible.get(id) !== kind || hidden.has(id))) out[key] = null;
  }
  return out;
}

export function meRoutes(app: HttpApp, h: HttpContext): void {
  const { svc, config } = h;

  type Req = Parameters<typeof requireUser>[0];

  /** Audit a failed re-check (throttled per user, so guessing leaves a trail but no flood). */
  const stepUpFailed = (req: Req, userId: string, purpose: string, factor: "password" | "totp") =>
    h.auditFailure(req, `stepup.fail\u0000${userId}`, {
      action: "stepup.fail",
      targetUserId: userId,
      details: { purpose, factor },
    });

  /**
   * A passkey proof for a sensitive action: stands for the password and the TOTP code together.
   * Fails with 403 `invalid_passkey` (rate limited like a wrong password), audits `stepup.ok`.
   */
  async function confirmPasskey(req: Req, proof: PasskeyProof, purpose: string): Promise<void> {
    const { user } = requireUser(req);
    await verifyPasskeyProof(h, req, user, proof, purpose);
    h.audit(req, {
      action: "stepup.ok",
      targetUserId: user.id,
      details: { purpose, factor: "passkey" },
    });
  }

  /** Neither a password nor a passkey was sent: say what is accepted. */
  const nothingSent = (user: User) => stepUpRequired(user, hasUsablePasskey(h, user.id));

  /** Re-check the password of a signed-in user for a sensitive action (rate limited on failure). */
  async function confirmPassword(
    req: Req,
    plain: string,
    purpose: string,
  ): Promise<ReturnType<HttpContext["sensitive"]>> {
    const { user } = requireUser(req);
    const guard = h.sensitive(req, user.id);
    guard.fail(); // reserved before the async verify, so parallel guesses are all counted
    if (!(await h.checkPassword(req, plain, user.passwordHash, guard.undo))) {
      stepUpFailed(req, user.id, purpose, "password");
      throw new HttpError(403, "invalid_credentials", "password is incorrect");
    }
    guard.undo();
    return guard;
  }

  const kindsOf = (list: { library: { id: string; kind: string } }[]): Map<string, string> =>
    new Map(list.map((a) => [a.library.id, a.library.kind]));
  const accessibleKinds = (user: User): Map<string, string> =>
    kindsOf(svc.libraries.listAccessible(user.id));

  const libraryView = (a: AccessibleLibrary, user: User) => ({
    id: a.library.id,
    name: a.library.name,
    kind: a.library.kind,
    bookLayout: a.library.bookLayout,
    role: a.role,
    canDownload: a.canDownload,
    canUpload: a.canUpload,
    owned: a.library.ownerUserId === user.id,
  });

  app.get("/api/me", async (req) => {
    const { user, session } = requireUser(req);
    const mfaSetupRequired =
      user.totpEnabledAt === null &&
      (session.mfaPending || totpRequired(user, config.auth.requireTotp));
    const up = h.deps.uploads;
    const reachable = mfaSetupRequired ? [] : svc.libraries.listAccessible(user.id);
    const hiddenIds = parseHiddenLibraries(user.preferences);
    const visible = reachable.filter((a) => !hiddenIds.has(a.library.id));
    const hiddenViews = reachable
      .filter((a) => hiddenIds.has(a.library.id))
      .map((a) => libraryView(a, user));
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
      // `libraries` is what the member listens to (reachable and not hidden), so clients that
      // predate the hide switch drop the section with no update. `hiddenLibraries` lists the rest.
      libraries: mfaSetupRequired ? [] : visible.map((a) => libraryView(a, user)),
      hiddenLibraries: hiddenViews,
      preferences: readPreferences(
        user.preferences,
        mfaSetupRequired ? new Map() : kindsOf(reachable),
      ),
      ...(h.deps.drive ? { drive: h.deps.drive.meView(user) } : {}),
      ...(up
        ? { quota: mfaSetupRequired ? null : up.quotaView(user), uploads: up.availability(user) }
        : {}),
      passkeys: passkeysView(user),
    };
  });

  /** Where passkeys work and how many of this user's do; the reason they are off is for admins. */
  function passkeysView(user: User) {
    const rp = h.passkeyRp;
    return rp.available
      ? {
          available: true,
          rpId: rp.rpId,
          origin: rp.webOrigin,
          reason: null,
          count: svc.passkeys.countUsable(user.id, rp.rpId),
          max: MAX_PASSKEYS,
        }
      : {
          available: false,
          rpId: null,
          origin: null,
          reason: user.isAdmin ? rp.reason : null,
          count: 0,
          max: MAX_PASSKEYS,
        };
  }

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
    // A whole-list replace. Ids the caller cannot reach (deleted or un-granted meanwhile) are dropped
    // silently, so a stale account screen never makes a later toggle fail; the rest is deduped.
    if (patch.hiddenLibraries !== undefined) {
      patch.hiddenLibraries = [...new Set(patch.hiddenLibraries.filter((id) => kinds.has(id)))];
    }
    const next: UserPreferences = { ...current, ...patch };
    svc.users.setPreferences(user.id, JSON.stringify(next));
    return { preferences: readPreferences(JSON.stringify(next), kinds) };
  });

  // A passkey proof can stand in for the current password (D5): a member who forgot it but has a
  // passkey sets a new one without an admin.
  app.post("/api/me/password", async (req) => {
    const body = parse(
      z.object({
        currentPassword: passwordField.optional(),
        newPassword: passwordField,
        passkey: PasskeyProof.optional(),
      }),
      req.body,
    );
    const { user, session } = requireUser(req);
    // Validate first: a passkey proof is single use and must not be spent on a weak password.
    const bad = validatePassword(body.newPassword, user.username);
    if (body.passkey) {
      if (bad) throw new HttpError(400, "invalid_password", bad);
      await confirmPasskey(req, body.passkey, "password.change");
    } else {
      if (body.currentPassword === undefined) throw nothingSent(user);
      const guard = await confirmPassword(req, body.currentPassword, "password.change");
      if (bad) throw new HttpError(400, "invalid_password", bad);
      guard.ok();
    }
    svc.users.setPassword(user.id, await hashPassword(body.newPassword), { except: session.id });
    h.audit(req, {
      action: "password.change",
      targetUserId: user.id,
      ...(body.passkey ? { details: { method: "passkey" } } : {}),
    });
    // A new password does not remove passkeys: tell the member how many can still sign in.
    return { ok: true, passkeysRemaining: passkeysRemaining(h, user.id) };
  });

  // --- TOTP ------------------------------------------------------------------------------------

  app.post("/api/me/totp/begin", async (req) => {
    const body = parse(
      z.object({ password: passwordField.optional(), passkey: PasskeyProof.optional() }),
      req.body,
    );
    const { user } = requireUser(req);
    if (user.totpEnabledAt !== null) {
      throw new HttpError(
        409,
        "totp_already_enabled",
        "two-factor authentication is already on; disable it first",
      );
    }
    // Same for every session state, including one restricted to forced enrolment (which cannot
    // reach the passkey routes, so it has no step-up ceremony to offer: the password it is).
    if (body.passkey) {
      await confirmPasskey(req, body.passkey, "totp.begin");
    } else {
      if (body.password === undefined) throw nothingSent(user);
      const guard = await confirmPassword(req, body.password, "totp.begin");
      guard.ok();
    }
    const res = svc.mfa.beginEnrolment(user.id);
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
      stepUpFailed(req, user.id, "totp.confirm", "totp");
      throw new HttpError(400, "invalid_code", "invalid code");
    }
    guard.ok();
    h.audit(req, { action: "totp.enrol", targetUserId: user.id });
    return { recoveryCodes: res.recoveryCodes };
  });

  app.post("/api/me/totp/disable", async (req) => {
    const body = parse(
      z.object({
        password: passwordField.optional(),
        code: codeField.optional(),
        passkey: PasskeyProof.optional(),
      }),
      req.body,
    );
    const { user } = requireUser(req);
    if (totpRequired(user, config.auth.requireTotp)) {
      throw new HttpError(403, "totp_required", "policy requires two-factor authentication");
    }
    if (user.totpEnabledAt === null) {
      throw new HttpError(409, "totp_not_enabled", "two-factor authentication is not enabled");
    }
    if (body.passkey) {
      await confirmPasskey(req, body.passkey, "totp.disable");
      svc.mfa.disable(user.id);
      h.audit(req, { action: "totp.disable", targetUserId: user.id });
      return { ok: true, passkeysRemaining: passkeysRemaining(h, user.id) };
    }
    if (body.password === undefined || body.code === undefined) throw nothingSent(user);
    const totpGuard = h.totpAccount(req, user.id); // refuse before spending an argon2 verify
    const guard = await confirmPassword(req, body.password, "totp.disable");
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
      stepUpFailed(req, user.id, "totp.disable", "totp");
      throw new HttpError(403, "invalid_code", "invalid code");
    }
    svc.mfa.disable(user.id);
    guard.ok();
    h.audit(req, { action: "totp.disable", targetUserId: user.id });
    return { ok: true, passkeysRemaining: passkeysRemaining(h, user.id) };
  });

  // New recovery codes need the password AND a current TOTP code: each code stands in for the
  // authenticator, so the password alone must not be enough to mint ten of them.
  app.post("/api/me/recovery-codes", async (req) => {
    const body = parse(
      z.object({
        password: passwordField.optional(),
        code: codeField.optional(),
        passkey: PasskeyProof.optional(),
      }),
      req.body,
    );
    const { user } = requireUser(req);
    if (user.totpEnabledAt === null) {
      throw new HttpError(409, "totp_not_enabled", "two-factor authentication is not enabled");
    }
    if (body.passkey) {
      await confirmPasskey(req, body.passkey, "recovery.regenerate");
      const recoveryCodes = svc.mfa.regenerateRecoveryCodes(user.id);
      h.audit(req, { action: "recovery.regenerate", targetUserId: user.id });
      return { recoveryCodes };
    }
    // Older clients send only the password: tell them what is missing before any check.
    if (body.password === undefined || body.code === undefined) throw nothingSent(user);
    const totpGuard = h.totpAccount(req, user.id); // refuse before spending an argon2 verify
    const guard = await confirmPassword(req, body.password, "recovery.regenerate");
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
      stepUpFailed(req, user.id, "recovery.regenerate", "totp");
      throw new HttpError(403, "invalid_code", "invalid code");
    }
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
    return { ok: true, passkeysRemaining: passkeysRemaining(h, user.id) };
  });
}
