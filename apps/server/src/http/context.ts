import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuditInput } from "../auth/audit.js";
import { type PasskeyRp, resolvePasskeyRp } from "../auth/passkey-rp.js";
import { verifyPassword } from "../auth/password.js";
import { loginPairKey } from "../auth/rate-limit.js";
import { createSemaphore, type Semaphore } from "../auth/semaphore.js";
import type { AuthServices } from "../auth/services.js";
import type { Config } from "../config.js";
import type { SessionKind, User } from "../db/schema.js";
import type { Logger } from "../lib/logger.js";
import { clientIp, rateLimitKey } from "./client-ip.js";
import { clearSessionCookies, sessionCookies } from "./cookies.js";
import { tooManyRequests } from "./errors.js";
import { type AuthHttpDeps, totpRequired } from "./session.js";

/** Same message for every failed login, whatever the reason. */
export const GENERIC_LOGIN_ERROR = { code: "invalid_credentials", message: "invalid credentials" };

export interface SessionUserView {
  id: string;
  username: string;
  displayName: string | null;
  isAdmin: boolean;
  totpEnabled: boolean;
}

export const sessionUserView = (u: User): SessionUserView => ({
  id: u.id,
  username: u.username,
  displayName: u.displayName,
  isAdmin: u.isAdmin,
  totpEnabled: u.totpEnabledAt !== null,
});

/** Admin-facing user record (no hashes, secrets or TOTP internals). */
export const adminUserView = (
  u: User,
  usage: { usedBytes: number; ownedLibraries: number } = { usedBytes: 0, ownedLibraries: 0 },
  passkeyCount = 0,
) => ({
  maxLibraries: u.maxLibraries,
  maxStorageBytes: u.maxStorageBytes,
  canUseDrive: u.canUseDrive,
  musicRequests: u.musicRequests,
  musicRequestsPerDay: u.musicRequestsPerDay,
  maxDriveLibraries: u.maxDriveLibraries,
  usedBytes: usage.usedBytes,
  ownedLibraries: usage.ownedLibraries,
  id: u.id,
  username: u.username,
  displayName: u.displayName,
  /** Private admin-only name; only this admin view may carry it. */
  adminLabel: u.adminLabel,
  isAdmin: u.isAdmin,
  disabled: u.disabledAt !== null,
  disabledAt: u.disabledAt,
  totpEnabled: u.totpEnabledAt !== null,
  /** Every passkey row of the user, other hosts' included (admin resets do not remove them). */
  passkeyCount,
  passwordChangedAt: u.passwordChangedAt,
  createdAt: u.createdAt,
  updatedAt: u.updatedAt,
});

/** Audit rows for rate-limit refusals are throttled per (scope, ip) so a flood cannot fill the DB. */
const RATE_AUDIT_INTERVAL_MS = 60_000;

/**
 * Throttle for audit rows written on every failure (failed logins, failed step-ups): at most
 * `PER_KEY` rows per key, and `OVERALL` rows per window for each class of row (see
 * `failureClass`), so a flood of anonymous failures cannot use up the budget of rows that name a
 * real account. The next row written for a key carries how many were left out. Address rotation
 * cannot grow the audit table without bound (at most 3 x OVERALL rows per window).
 */
export const FAILURE_AUDIT = { PER_KEY: 5, OVERALL: 300, WINDOW_MS: 15 * 60_000 } as const;

/**
 * The budget a failure row counts against: `stepup` (needs a signed-in session), `targeted` (names
 * a real account) or `anonymous` (unknown names, bad ceremonies: anyone can make these).
 */
export const failureClass = (input: AuditInput): "stepup" | "targeted" | "anonymous" =>
  input.action === "stepup.fail" ? "stepup" : input.targetUserId ? "targeted" : "anonymous";

/**
 * Password checks running at once (login and step-up), how many may wait, and how many of those
 * may come from one rate-limit key. Each is a 19 MiB argon2 on libuv's small thread pool (shared
 * with file reads and DNS), so a flood must not take all of it. Past the queue the request answers
 * 429 at once; one source cannot fill the queue and starve everyone else.
 */
export const LOGIN_VERIFY_SLOTS = { max: 2, queue: 64, perKey: 2 } as const;

export interface HttpContext {
  deps: AuthHttpDeps;
  svc: AuthServices;
  config: Pick<Config, "publicUrl" | "auth" | "plays">;
  /** Where passkeys work (or why not): `SB_PASSKEYS` resolved once from the public URL. */
  passkeyRp: PasskeyRp;
  logger: Logger;
  /** Append an audit event; the IP and (signed-in) actor are filled in from the request. */
  audit(req: FastifyRequest, input: AuditInput): void;
  /**
   * Audit a failure event, throttled per `key` and overall (see FAILURE_AUDIT). Rows that are left
   * out are counted in `details.suppressed` of the next row written for the same key.
   */
  auditFailure(req: FastifyRequest, key: string, input: AuditInput): void;
  /** Refuse with 429 (Retry-After), counting the metric and writing the audit event. */
  refuse(req: FastifyRequest, scope: string, retryAfterSec: number): never;
  /** Shared per-IP limit of setup / invite / password-reset endpoints; every request counts. */
  publicLimit(req: FastifyRequest): void;
  /**
   * Failure-counted limit for password/code checks of a signed-in user. Before an async check,
   * call `fail()` first (reserve) and `undo()` once it succeeded, so parallel requests are counted.
   */
  sensitive(req: FastifyRequest, userId: string): { fail(): void; undo(): void; ok(): void };
  /** The argon2 slots shared by password login and every step-up password check. */
  verifySlots: Semaphore;
  /**
   * `verifyPassword` through `verifySlots` (keyed by the caller's rate-limit key). When the slots
   * are full, calls `onBusy` (give reservations back there) and answers 429.
   */
  checkPassword(
    req: FastifyRequest,
    plain: string,
    hash: string,
    onBusy: () => void,
  ): Promise<boolean>;
  /**
   * Per-account limit on wrong TOTP codes (in addition to the per-IP limits). Refuses with 429
   * before any code is checked once the account has used up its wrong guesses; call `fail()` after
   * a wrong code. A correct code never resets the counter. Recovery codes are not covered.
   */
  totpAccount(req: FastifyRequest, userId: string): { fail(): void };
  /** Create a session for `user` and put it in the reply the way login does. */
  startSession(
    req: FastifyRequest,
    reply: FastifyReply,
    user: User,
    opts: { kind: SessionKind; deviceName?: string | null },
  ): { mfaSetupRequired: boolean; body: Record<string, unknown> };
  clearCookie(reply: FastifyReply): void;
  /** The caller's address as `clientIp(req)` resolves it. */
  clientIp(req: FastifyRequest): string;
  /** The caller's rate-limit bucket (IPv6 cut to /64): key every per-address limiter with this. */
  rateKey(req: FastifyRequest): string;
  /** `${publicUrl}${path}`, or undefined (with a warning) when SB_PUBLIC_URL is unset. */
  link(path: string): string | undefined;
}

export function createHttpContext(deps: AuthHttpDeps, logger: Logger): HttpContext {
  const { services: svc, config, metrics } = deps;
  const lastRateAudit = new Map<string, { at: number; suppressed: number }>();
  const failureAudit = new Map<string, { start: number; written: number; suppressed: number }>();
  let failureWindow = { start: 0, written: { stepup: 0, targeted: 0, anonymous: 0 } };
  const verifySlots = createSemaphore(LOGIN_VERIFY_SLOTS);

  const ctx: HttpContext = {
    deps,
    svc,
    config,
    // Embedders and tests that pass no resolved setting get the default (`auto`) for their URL.
    passkeyRp:
      config.passkeys ?? resolvePasskeyRp(config.publicUrl, config.androidCertSha256 ?? [], "auto"),
    logger,

    clientIp: (req) => clientIp(req),
    rateKey: (req) => rateLimitKey(req),

    audit(req, input) {
      svc.audit.append({
        ...input,
        actorUserId:
          input.actorUserId !== undefined ? input.actorUserId : (req.auth?.user.id ?? null),
        ip: input.ip ?? clientIp(req),
      });
    },

    auditFailure(req, key, input) {
      const t = svc.now();
      if (t - failureWindow.start >= FAILURE_AUDIT.WINDOW_MS)
        failureWindow = { start: t, written: { stepup: 0, targeted: 0, anonymous: 0 } };
      const cls = failureClass(input);
      let k = failureAudit.get(key);
      if (!k || t - k.start >= FAILURE_AUDIT.WINDOW_MS) {
        k = { start: t, written: 0, suppressed: k?.suppressed ?? 0 };
        failureAudit.set(key, k);
        if (failureAudit.size > 10_000) failureAudit.clear();
      }
      if (
        k.written >= FAILURE_AUDIT.PER_KEY ||
        failureWindow.written[cls] >= FAILURE_AUDIT.OVERALL
      ) {
        k.suppressed++;
        return;
      }
      k.written++;
      failureWindow.written[cls]++;
      const suppressed = k.suppressed;
      k.suppressed = 0;
      ctx.audit(req, {
        ...input,
        details: { ...input.details, ...(suppressed > 0 ? { suppressed } : {}) },
      });
    },

    refuse(req, scope, retryAfterSec) {
      metrics.authRateLimited.inc({ scope });
      const ip = rateLimitKey(req);
      const key = `${scope}\u0000${ip}`;
      const t = svc.now();
      const last = lastRateAudit.get(key);
      if (!last || t - last.at >= RATE_AUDIT_INTERVAL_MS) {
        ctx.audit(req, {
          action: "rate_limit",
          details: { scope, retryAfterSec, suppressed: last?.suppressed ?? 0 },
        });
        lastRateAudit.set(key, { at: t, suppressed: 0 });
        if (lastRateAudit.size > 10_000) lastRateAudit.clear();
      } else {
        last.suppressed++;
      }
      throw tooManyRequests(retryAfterSec);
    },

    publicLimit(req) {
      const r = svc.rateLimiters.publicIp.hit(rateLimitKey(req));
      if (!r.allowed) ctx.refuse(req, "public_ip", r.retryAfterSec);
    },

    sensitive(req, userId) {
      const ip = rateLimitKey(req);
      const key = loginPairKey(ip, `~sensitive:${userId}`);
      const { loginPair: pair, stepUpAccount: account } = svc.rateLimiters;
      const r = pair.check(key);
      if (!r.allowed) ctx.refuse(req, "sensitive", r.retryAfterSec);
      // Per account too: a new address must not bring a fresh budget of guesses.
      const a = account.check(userId);
      if (!a.allowed) ctx.refuse(req, "sensitive_account", a.retryAfterSec);
      // Reservations this guard holds, so `undo` and `ok` only ever give back its own.
      let held = 0;
      return {
        fail: () => {
          pair.hit(key);
          account.hit(userId);
          held++;
        },
        undo: () => {
          if (held === 0) return;
          held--;
          pair.release(key);
          account.release(userId);
        },
        // A correct proof clears this address's count, but not the failures others caused.
        ok: () => {
          if (held > 0) {
            held--;
            account.release(userId);
          }
          pair.reset(key);
        },
      };
    },

    verifySlots,

    async checkPassword(req, plain, hash, onBusy) {
      const release = await verifySlots.acquire(rateLimitKey(req));
      if (!release) {
        onBusy();
        metrics.authRateLimited.inc({ scope: "login_busy" });
        throw tooManyRequests(1);
      }
      try {
        return await verifyPassword(plain, hash);
      } finally {
        release();
      }
    },

    totpAccount(req, userId) {
      const limiter = svc.rateLimiters.totpAccount;
      const r = limiter.check(userId);
      if (!r.allowed) ctx.refuse(req, "totp_account", r.retryAfterSec);
      return {
        fail: () => {
          limiter.hit(userId);
          const after = limiter.check(userId);
          if (!after.allowed) {
            // This wrong code used up the budget: the account is now locked for TOTP.
            deps.metrics.authRateLimited.inc({ scope: "totp_account" });
            ctx.audit(req, {
              action: "rate_limit",
              actorUserId: req.auth?.user.id ?? null,
              targetUserId: userId,
              details: { scope: "totp_account", retryAfterSec: after.retryAfterSec, tripped: true },
            });
          }
        },
      };
    },

    startSession(req, reply, user, opts) {
      const mfaSetupRequired =
        user.totpEnabledAt === null && totpRequired(user, config.auth.requireTotp);
      const { token, session } = svc.sessions.create({
        userId: user.id,
        kind: opts.kind,
        deviceName: opts.deviceName ?? null,
        userAgent: req.headers["user-agent"] ?? null,
        ip: clientIp(req),
        mfaPending: mfaSetupRequired,
      });
      const body: Record<string, unknown> = {
        user: sessionUserView(user),
        mfaSetupRequired,
        expiresAt: session.absoluteExpiresAt,
      };
      if (opts.kind === "web") {
        const maxAge = (session.idleExpiresAt - session.createdAt) / 1000;
        reply.header("set-cookie", sessionCookies(token, maxAge, config.auth.cookieSecure));
      } else {
        // Devices have no cookie jar: the bearer token is returned once, in the body.
        body.token = token;
      }
      return { mfaSetupRequired, body };
    },

    clearCookie(reply) {
      reply.header("set-cookie", clearSessionCookies(config.auth.cookieSecure));
    },

    link(path) {
      if (config.publicUrl) return `${config.publicUrl}${path}`;
      logger.warn("SB_PUBLIC_URL is not set: cannot build the link, returning the code only");
      return undefined;
    },
  };
  return ctx;
}
