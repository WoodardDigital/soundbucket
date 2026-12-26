import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireUser } from "../../auth/authorize.js";
import { DecryptError } from "../../auth/crypto.js";
import {
  hashPassword,
  needsRehash,
  validatePassword,
  verifyDummy,
  verifyPassword,
} from "../../auth/password.js";
import { loginAccountKey, loginPairKey } from "../../auth/rate-limit.js";
import { normalizeUsername, USERNAME_PATTERN } from "../../auth/users.js";
import type { User } from "../../db/schema.js";
import { rateLimitKeyOf } from "../client-ip.js";
import { GENERIC_LOGIN_ERROR, type HttpContext, LOGIN_VERIFY_SLOTS } from "../context.js";
import { HttpError, parse, tooManyRequests } from "../errors.js";
import type { HttpApp } from "../session.js";

const clientField = z.enum(["web", "device"]).default("web");
const deviceName = z.string().trim().min(1).max(100).optional();
const password = z.string().min(1).max(1024);

const loginBody = z.object({
  username: z.string().min(1).max(64),
  password,
  client: clientField,
  deviceName,
});

const mfaBody = z
  .object({
    challenge: z.string().min(1).max(256),
    code: z.string().min(1).max(32).optional(),
    recoveryCode: z.string().min(1).max(64).optional(),
  })
  .refine((b) => (b.code === undefined) !== (b.recoveryCode === undefined), {
    message: "provide exactly one of code or recoveryCode",
  });

const setupBody = z.object({
  token: z.string().min(1).max(256),
  username: z.string().min(1).max(64),
  password,
  displayName: z.string().trim().max(100).optional(),
  client: clientField,
  deviceName,
});

const invalidCredentials = () =>
  new HttpError(401, GENERIC_LOGIN_ERROR.code, GENERIC_LOGIN_ERROR.message);

/** The argon2 slots of login and step-up (defined with the context, which owns them). */
export { LOGIN_VERIFY_SLOTS };

/**
 * What the audit row of a failed login keeps of the typed name. People type passwords into the
 * username box: a name of an account that does not exist is kept only if it looks like a username.
 */
export function auditedUsername(typed: string, known: boolean): string {
  const name = normalizeUsername(typed).slice(0, 64);
  return known || USERNAME_PATTERN.test(name) ? name : "(not a username)";
}

export function authRoutes(app: HttpApp, h: HttpContext): void {
  const { svc, deps } = h;
  const pub = { config: { public: true } };
  const verifySlots = h.verifySlots;

  /** Log a TOTP decryption failure clearly and carry on as a failed check. */
  const decryptFailed = (userId: string, err: DecryptError) => {
    h.logger.error(
      { userId, err: err.message },
      "TOTP secret cannot be decrypted — SB_SECRET_KEY differs from the one used when it was enrolled",
    );
  };

  // --- first run -------------------------------------------------------------------------------

  app.post("/api/setup", pub, async (req, reply) => {
    h.publicLimit(req);
    const body = parse(setupBody, req.body);
    if (!svc.setup.isNeeded()) {
      throw new HttpError(409, "setup_complete", "setup is already complete");
    }
    // Cheap constant-time token check first, so a wrong token never costs an argon2 hash.
    if (!svc.setup.verifyToken(body.token)) {
      throw new HttpError(403, "invalid_setup_token", "invalid setup token");
    }
    const bad = validatePassword(body.password, normalizeUsername(body.username));
    if (bad) throw new HttpError(400, "invalid_password", bad);
    const passwordHash = await hashPassword(body.password);
    const user = svc.setup.complete({
      token: body.token,
      username: body.username,
      passwordHash,
      displayName: body.displayName,
    });
    h.audit(req, { action: "setup", actorUserId: user.id, targetUserId: user.id });
    const { body: out } = h.startSession(req, reply, user, {
      kind: body.client,
      deviceName: body.deviceName,
    });
    return reply.code(201).send(out);
  });

  // --- login -----------------------------------------------------------------------------------

  app.post("/api/auth/login", pub, async (req, reply) => {
    const body = parse(loginBody, req.body);
    const ip = h.rateKey(req);
    const pairKey = loginPairKey(ip, body.username);
    const accountKey = loginAccountKey(body.username);
    const { loginPair, loginIp, loginAccount } = svc.rateLimiters;

    // check() before touching credentials. Then reserve the attempt as a failure BEFORE the async
    // argon2 verification (check + hit run without an await in between), so a burst of parallel
    // guesses cannot all pass check(); a correct password gives the reservation back.
    const pair = loginPair.check(pairKey);
    const perIp = loginIp.check(ip);
    if (!pair.allowed || !perIp.allowed) {
      deps.metrics.authLogins.inc({ outcome: "rate_limited" });
      const scope = !pair.allowed ? "login_pair" : "login_ip";
      h.refuse(req, scope, Math.max(pair.retryAfterSec, perIp.retryAfterSec));
    }
    // Per username from every address: a short pause, the same answer for names that do not exist.
    // An address that already has a live session of this user is neither counted nor paused (the
    // per-pair and per-address limits above still apply), so strangers cannot lock the owner out
    // at home. Everyone else gets the same answer whether the name exists or has sessions.
    const trusted = svc.sessions
      .liveIpsForUsername(body.username)
      .some((sessionIp) => rateLimitKeyOf(sessionIp) === ip);
    if (!trusted) {
      const account = loginAccount.check(accountKey);
      if (!account.allowed) {
        deps.metrics.authLogins.inc({ outcome: "rate_limited" });
        h.refuse(req, "login_account", account.retryAfterSec);
      }
    }
    loginPair.hit(pairKey);
    loginIp.hit(ip);
    if (!trusted) loginAccount.hit(accountKey);

    const release = await verifySlots.acquire(ip);
    if (!release) {
      // Busy, not wrong: give the reservations back.
      loginPair.release(pairKey);
      loginIp.release(ip);
      if (!trusted) loginAccount.release(accountKey);
      deps.metrics.authLogins.inc({ outcome: "rate_limited" });
      deps.metrics.authRateLimited.inc({ scope: "login_busy" });
      throw tooManyRequests(1);
    }
    let user: User | undefined;
    let ok = false;
    try {
      user = svc.users.findByUsername(body.username);
      // Unknown and disabled users cost the same argon2 verification as a real one.
      ok =
        user !== undefined && user.disabledAt === null
          ? await verifyPassword(body.password, user.passwordHash)
          : await verifyDummy(body.password);
    } finally {
      release();
    }
    if (!user || user.disabledAt !== null || !ok) {
      deps.metrics.authLogins.inc({ outcome: "invalid_credentials" });
      // Throttled per address key: a flood from rotating addresses cannot fill the audit table.
      h.auditFailure(req, `login.fail\u0000${ip}`, {
        action: "login.fail",
        actorUserId: null,
        targetUserId: user?.id ?? null,
        details: {
          username: auditedUsername(body.username, user !== undefined),
          reason: !user ? "unknown_user" : user.disabledAt !== null ? "disabled" : "bad_password",
        },
      });
      throw invalidCredentials();
    }
    loginPair.reset(pairKey);
    loginIp.release(ip);
    // A correct password is not a failure, but it does not wipe the failures of others either.
    if (!trusted) loginAccount.release(accountKey);
    if (needsRehash(user.passwordHash)) {
      svc.users.rehashPassword(user.id, await hashPassword(body.password));
    }

    if (user.totpEnabledAt !== null) {
      const { token } = svc.challenges.create({
        userId: user.id,
        kind: body.client,
        deviceName: body.deviceName,
      });
      deps.metrics.authLogins.inc({ outcome: "mfa_required" });
      return { mfaRequired: true, challenge: token };
    }
    return finishLogin(req, reply, user, body.client, body.deviceName);
  });

  function finishLogin(
    req: FastifyRequest,
    reply: FastifyReply,
    user: User,
    kind: "web" | "device",
    name: string | undefined | null,
  ) {
    const { body } = h.startSession(req, reply, user, { kind, deviceName: name });
    deps.metrics.authLogins.inc({ outcome: "ok" });
    h.audit(req, {
      action: "login.ok",
      actorUserId: user.id,
      targetUserId: user.id,
      details: { kind },
    });
    return body;
  }

  app.post("/api/auth/login/mfa", pub, async (req, reply) => {
    const body = parse(mfaBody, req.body);
    const ip = h.rateKey(req);
    const { loginIp } = svc.rateLimiters;
    const perIp = loginIp.check(ip);
    if (!perIp.allowed) {
      deps.metrics.authLogins.inc({ outcome: "rate_limited" });
      h.refuse(req, "login_ip", perIp.retryAfterSec);
    }

    const attempt = svc.challenges.beginAttempt(body.challenge);
    if (!attempt.ok) {
      loginIp.hit(ip);
      deps.metrics.authLogins.inc({ outcome: "mfa_failed" });
      throw new HttpError(401, "invalid_challenge", "login challenge is invalid or has expired");
    }
    const { challenge } = attempt;
    const user = svc.users.getById(challenge.userId);
    if (!user || user.disabledAt !== null) {
      svc.challenges.complete(challenge.id);
      loginIp.hit(ip);
      deps.metrics.authLogins.inc({ outcome: "mfa_failed" });
      throw new HttpError(401, "invalid_challenge", "login challenge is invalid or has expired");
    }

    let verified = false;
    const viaRecovery = body.recoveryCode !== undefined;
    // Per-account wrong-code limit applies to TOTP codes only; recovery codes stay per-IP.
    const totpGuard = viaRecovery ? undefined : h.totpAccount(req, user.id);
    try {
      verified = viaRecovery
        ? svc.mfa.consumeRecoveryCode(user.id, body.recoveryCode ?? "")
        : svc.mfa.verifyCode(user.id, body.code ?? "");
    } catch (err) {
      if (!(err instanceof DecryptError)) throw err;
      decryptFailed(user.id, err);
    }
    if (!verified) {
      totpGuard?.fail();
      loginIp.hit(ip);
      deps.metrics.authLogins.inc({ outcome: "mfa_failed" });
      h.audit(req, {
        action: "mfa.fail",
        actorUserId: null,
        targetUserId: user.id,
        details: { method: viaRecovery ? "recovery" : "totp", attemptsLeft: attempt.attemptsLeft },
      });
      throw new HttpError(401, "invalid_code", "invalid code", {});
    }

    svc.challenges.complete(challenge.id);
    h.audit(req, {
      action: "mfa.ok",
      actorUserId: user.id,
      targetUserId: user.id,
      details: { method: viaRecovery ? "recovery" : "totp" },
    });
    if (viaRecovery) {
      h.audit(req, {
        action: "recovery.use",
        actorUserId: user.id,
        targetUserId: user.id,
        details: { remaining: svc.mfa.remainingRecoveryCodes(user.id) },
      });
    }
    return finishLogin(req, reply, user, challenge.kind, challenge.deviceName);
  });

  // --- logout ----------------------------------------------------------------------------------

  app.post("/api/auth/logout", async (req, reply) => {
    const auth = requireUser(req);
    svc.sessions.revoke(auth.session.id);
    h.audit(req, {
      action: "logout",
      targetUserId: auth.user.id,
      details: { sessionId: auth.session.id },
    });
    h.clearCookie(reply);
    return { ok: true };
  });
}
