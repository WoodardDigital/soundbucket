import {
  PasskeyLoginBody,
  PasskeyProof,
  PasskeyRegisterBody,
  PasskeyRenameBody,
} from "@soundbucket/api";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAdmin, requireUser } from "../../auth/authorize.js";
import {
  type AvailableRp,
  authenticationOptions,
  checkAssertion,
  checkRegistration,
  DEFAULT_PASSKEY_NAME,
  MAX_PASSKEYS,
  passkeyView,
  registrationOptions,
} from "../../auth/passkeys.js";
import { counterRegression, proofFromBody, requireStepUp } from "../../auth/step-up.js";
import type { Passkey } from "../../db/schema.js";
import { GENERIC_LOGIN_ERROR, type HttpContext } from "../context.js";
import { HttpError, notFound, parse } from "../errors.js";
import type { HttpApp } from "../session.js";

const idParam = z.string().min(1).max(64);

/** The WebAuthn origin of an Android app (see `androidOrigin`); a browser cannot sign one. */
const isAndroidOrigin = (origin: string) => origin.startsWith("android:apk-key-hash:");

/** Step-up fields, as every other step-up action takes them (see `requireStepUp`). */
const stepUpBody = z.object({
  currentPassword: z.string().min(1).max(1024).optional(),
  totpCode: z.string().min(1).max(32).optional(),
  passkey: PasskeyProof.optional(),
});

const invalidCredentials = () =>
  new HttpError(401, GENERIC_LOGIN_ERROR.code, GENERIC_LOGIN_ERROR.message);

/**
 * Passkeys (WebAuthn): username-less sign-in, registration and management for the signed-in user,
 * step-up options, and the admin list/remove actions. The ceremony endpoints answer 404
 * `passkeys_unavailable` when passkeys are off; listing and removing rows always work.
 *
 * Nothing here logs or audits a credential id, public key, challenge, ceremony id or response:
 * only the internal passkey id and its name.
 */
export function passkeyRoutes(app: HttpApp, h: HttpContext): void {
  const { svc, deps } = h;
  const rp = h.passkeyRp;
  const currentRpId = rp.available ? rp.rpId : null;
  const pub = { config: { public: true } };
  const ceremonies = svc.passkeyCeremonies;

  if (!rp.available) {
    h.logger.info(`passkeys: off (${rp.reason})`);
  } else {
    const stale = svc.passkeys.countOtherRp(rp.rpId);
    if (stale > 0) {
      h.logger.warn(
        { count: stale, rpId: rp.rpId },
        "passkeys: some were made for another host name and do not work at SB_PUBLIC_URL",
      );
    }
  }

  /** The relying party, or 404 `passkeys_unavailable` (the reason for signed-in admins only). */
  function available(req: FastifyRequest): AvailableRp {
    if (rp.available) return rp;
    throw new HttpError(
      404,
      "passkeys_unavailable",
      "passkeys are not available on this server",
      {},
      req.auth?.user.isAdmin ? { reason: rp.reason } : {},
    );
  }

  /** Every options request counts against the caller's address. */
  function optionsLimit(req: FastifyRequest): void {
    const r = svc.rateLimiters.passkeyOptionsIp.hit(h.rateKey(req));
    if (!r.allowed) h.refuse(req, "passkey_options", r.retryAfterSec);
  }

  const view = (row: Passkey) => passkeyView(row, currentRpId);

  // --- sign in (public) ------------------------------------------------------------------------

  // No username: the answer is the same for everyone, so nothing can be enumerated.
  app.post("/api/auth/passkey/options", pub, async (req) => {
    const party = available(req);
    optionsLimit(req);
    const publicKey = await authenticationOptions(party);
    const c = ceremonies.create({
      purpose: "login",
      challenge: publicKey.challenge,
      userId: null,
      sessionId: null,
    });
    return { ceremony: c.id, publicKey };
  });

  app.post("/api/auth/passkey/verify", pub, async (req, reply) => {
    const party = available(req);
    const body = parse(PasskeyLoginBody, req.body);
    const ip = h.rateKey(req);
    const limiter = svc.rateLimiters.passkeyVerifyIp;
    // Never the password limiters: a password lockout does not block a passkey, and there is
    // nothing to guess here that could lock anyone out.
    const r = limiter.check(ip);
    if (!r.allowed) {
      deps.metrics.authLogins.inc({ outcome: "rate_limited" });
      h.refuse(req, "passkey_ip", r.retryAfterSec);
    }
    limiter.hit(ip); // reserved before the async verify; given back on success

    const ceremony = ceremonies.take(body.ceremony, "login");
    if (!ceremony) {
      deps.metrics.authLogins.inc({ outcome: "invalid_challenge" });
      throw new HttpError(401, "invalid_challenge", "sign-in has expired; try again");
    }

    const fail = (reason: string, userId: string | null = null): never => {
      deps.metrics.authLogins.inc({ outcome: "invalid_credentials" });
      h.auditFailure(req, `login.fail\u0000${ip}`, {
        action: "login.fail",
        actorUserId: null,
        targetUserId: userId,
        details: { method: "passkey", reason },
      });
      throw invalidCredentials();
    };

    // A credential id is not a secret: nothing names the account (audit target, disabled check)
    // until the signature has verified, so junk posted for someone's id leaves no rows about them.
    const row = svc.passkeys.findByCredential(body.response.id, party.rpId);
    if (!row) return fail("unknown_credential");
    // The account is always the row's; a handle sent along must agree with it.
    const handle = body.response.response.userHandle;
    if (handle && handle !== row.userHandle) return fail("user_handle");
    const res = await checkAssertion(party, row, body.response, ceremony.challenge);
    if (!res.ok) {
      // A counter regression comes after a verified signature, so it may name the account.
      if (res.reason === "counter") {
        counterRegression(h, req, row);
        return fail(res.reason, row.userId);
      }
      return fail(res.reason);
    }
    const user = svc.users.getById(row.userId);
    if (!user || user.disabledAt !== null) return fail("disabled", row.userId);
    // A bearer token only for the Android app: its assertions carry an `android:apk-key-hash:`
    // origin, which a web page cannot produce. A script on the web origin asking for `device`
    // would otherwise get a token it can carry elsewhere. (Password sign-in still accepts
    // `client: "device"` from anyone: the released app depends on it and it has no signed origin.)
    if (body.client === "device" && !isAndroidOrigin(res.origin)) {
      return fail("client_origin", user.id);
    }
    svc.passkeys.recordUse(row.id, { signCount: res.signCount, backedUp: res.backedUp });
    limiter.release(ip);

    // No TOTP step: a passkey with user verification replaces password and code (D1).
    const { body: out } = h.startSession(req, reply, user, {
      kind: body.client,
      deviceName: body.deviceName,
    });
    deps.metrics.authLogins.inc({ outcome: "ok" });
    h.audit(req, {
      action: "login.ok",
      actorUserId: user.id,
      targetUserId: user.id,
      details: { kind: body.client, method: "passkey", passkeyId: row.id },
    });
    return out;
  });

  // --- the signed-in user's passkeys -----------------------------------------------------------

  app.get("/api/me/passkeys", async (req) => {
    const { user } = requireUser(req);
    return { passkeys: svc.passkeys.listForUser(user.id).map(view), max: MAX_PASSKEYS };
  });

  // Adding a passkey adds a way into the account: it needs a step-up (password and code, or a
  // passkey the user already has).
  app.post("/api/me/passkeys/options", async (req) => {
    const party = available(req);
    const body = parse(stepUpBody, req.body);
    const { user, session } = requireUser(req);
    await requireStepUp(h, req, user, proofFromBody(body), "passkey.register");
    if (svc.passkeys.countForUser(user.id) >= MAX_PASSKEYS) {
      throw new HttpError(409, "passkey_limit", `at most ${MAX_PASSKEYS} passkeys per account`);
    }
    const r = svc.rateLimiters.passkeyRegister.hit(user.id);
    if (!r.allowed) h.refuse(req, "passkey_register", r.retryAfterSec);
    const userHandle = svc.passkeys.handleFor(user.id);
    const publicKey = await registrationOptions(
      party,
      user,
      userHandle,
      svc.passkeys.listUsable(user.id, party.rpId),
    );
    const c = ceremonies.create({
      purpose: "register",
      challenge: publicKey.challenge,
      userId: user.id,
      sessionId: session.id,
      userHandle,
    });
    return { ceremony: c.id, publicKey };
  });

  app.post("/api/me/passkeys", async (req, reply) => {
    const party = available(req);
    const body = parse(PasskeyRegisterBody, req.body);
    const { user, session } = requireUser(req);
    const c = ceremonies.take(body.ceremony, "register");
    // 400, not 401: a 401 on a signed-in call means "signed out" to the clients.
    if (!c || c.userId !== user.id || c.sessionId !== session.id || !c.userHandle) {
      throw new HttpError(400, "invalid_challenge", "this request has expired; start again");
    }
    const check = await checkRegistration(party, body.response, c.challenge);
    if (!check.ok) {
      throw new HttpError(
        400,
        "passkey_verification_failed",
        "that passkey cannot be used: it must be able to check a PIN, fingerprint or face",
      );
    }
    const res = svc.passkeys.insert({
      userId: user.id,
      userHandle: c.userHandle,
      rpId: party.rpId,
      name: body.name ?? DEFAULT_PASSKEY_NAME,
      credentialId: check.credentialId,
      publicKey: check.publicKey,
      signCount: check.signCount,
      transports: check.transports,
      aaguid: check.aaguid,
      deviceType: check.deviceType,
      backedUp: check.backedUp,
    });
    if (!res.ok) {
      throw res.reason === "limit"
        ? new HttpError(409, "passkey_limit", `at most ${MAX_PASSKEYS} passkeys per account`)
        : new HttpError(409, "passkey_exists", "this passkey is already registered");
    }
    const row = res.passkey;
    h.audit(req, {
      action: "passkey.add",
      targetUserId: user.id,
      details: {
        passkeyId: row.id,
        name: row.name,
        synced: row.backedUp,
        deviceType: row.deviceType,
      },
    });
    return reply.code(201).send({ passkey: view(row) });
  });

  app.patch<{ Params: { id: string } }>("/api/me/passkeys/:id", async (req) => {
    const id = parse(idParam, req.params.id);
    const { name } = parse(PasskeyRenameBody, req.body);
    const { user } = requireUser(req);
    const row = svc.passkeys.rename(user.id, id, name);
    if (!row) throw notFound("passkey", "passkey_not_found");
    h.audit(req, {
      action: "passkey.rename",
      targetUserId: user.id,
      details: { passkeyId: row.id, name: row.name },
    });
    return { passkey: view(row) };
  });

  // No step-up (D8): removing a passkey cannot lock anyone out, the password keeps working.
  app.delete<{ Params: { id: string } }>("/api/me/passkeys/:id", async (req) => {
    const id = parse(idParam, req.params.id);
    const { user } = requireUser(req);
    const row = svc.passkeys.remove(user.id, id);
    if (!row) throw notFound("passkey", "passkey_not_found");
    h.audit(req, {
      action: "passkey.remove",
      targetUserId: user.id,
      details: { passkeyId: row.id, name: row.name },
    });
    return { ok: true };
  });

  // Options for a passkey step-up: only this user's usable passkeys, tied to this session, single
  // use (every sensitive action needs a fresh assertion).
  app.post("/api/me/passkeys/step-up", async (req) => {
    const party = available(req);
    const { user, session } = requireUser(req);
    optionsLimit(req);
    const rows = svc.passkeys.listUsable(user.id, party.rpId);
    if (rows.length === 0) {
      throw new HttpError(409, "no_passkeys", "you have no passkey that works at this address");
    }
    const publicKey = await authenticationOptions(party, rows);
    const c = ceremonies.create({
      purpose: "stepup",
      challenge: publicKey.challenge,
      userId: user.id,
      sessionId: session.id,
    });
    return { ceremony: c.id, publicKey };
  });

  // --- admin (the session hook gates /api/admin/* by URL pattern) ------------------------------

  const mustUser = (id: string) => {
    const u = svc.users.getById(parse(idParam, id));
    if (!u) throw notFound("user", "user_not_found");
    return u;
  };

  app.get<{ Params: { id: string } }>("/api/admin/users/:id/passkeys", async (req) => {
    requireAdmin(req);
    const target = mustUser(req.params.id);
    return { passkeys: svc.passkeys.listForUser(target.id).map(view) };
  });

  // Admins can remove passkeys but never add one for someone else. Sessions are not ended here;
  // "Revoke sessions" does that.
  app.delete<{ Params: { id: string; passkeyId: string } }>(
    "/api/admin/users/:id/passkeys/:passkeyId",
    async (req) => {
      requireAdmin(req);
      const target = mustUser(req.params.id);
      const row = svc.passkeys.remove(target.id, parse(idParam, req.params.passkeyId));
      if (!row) throw notFound("passkey", "passkey_not_found");
      h.audit(req, {
        action: "passkey.remove",
        targetUserId: target.id,
        details: { passkeyId: row.id, name: row.name },
      });
      return { ok: true };
    },
  );

  app.delete<{ Params: { id: string } }>("/api/admin/users/:id/passkeys", async (req) => {
    requireAdmin(req);
    const target = mustUser(req.params.id);
    const removed = svc.passkeys.removeAll(target.id);
    h.audit(req, {
      action: "passkey.remove",
      targetUserId: target.id,
      details: { all: true, removed },
    });
    return { removed };
  });
}
