import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuditInput } from "../auth/audit.js";
import { loginPairKey } from "../auth/rate-limit.js";
import type { AuthServices } from "../auth/services.js";
import type { Config } from "../config.js";
import type { SessionKind, User } from "../db/schema.js";
import type { Logger } from "../lib/logger.js";
import { clientIp } from "./client-ip.js";
import { clearSessionCookie, sessionCookie } from "./cookies.js";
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
  passwordChangedAt: u.passwordChangedAt,
  createdAt: u.createdAt,
  updatedAt: u.updatedAt,
});

/** Audit rows for rate-limit refusals are throttled per (scope, ip) so a flood cannot fill the DB. */
const RATE_AUDIT_INTERVAL_MS = 60_000;

export interface HttpContext {
  deps: AuthHttpDeps;
  svc: AuthServices;
  config: Pick<Config, "publicUrl" | "auth" | "plays">;
  logger: Logger;
  /** Append an audit event; the IP and (signed-in) actor are filled in from the request. */
  audit(req: FastifyRequest, input: AuditInput): void;
  /** Refuse with 429 (Retry-After), counting the metric and writing the audit event. */
  refuse(req: FastifyRequest, scope: string, retryAfterSec: number): never;
  /** Shared per-IP limit of setup / invite / password-reset endpoints; every request counts. */
  publicLimit(req: FastifyRequest): void;
  /**
   * Failure-counted limit for password/code checks of a signed-in user. Before an async check,
   * call `fail()` first (reserve) and `undo()` once it succeeded, so parallel requests are counted.
   */
  sensitive(req: FastifyRequest, userId: string): { fail(): void; undo(): void; ok(): void };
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
  /** `${publicUrl}${path}`, or undefined (with a warning) when SB_PUBLIC_URL is unset. */
  link(path: string): string | undefined;
}

export function createHttpContext(deps: AuthHttpDeps, logger: Logger): HttpContext {
  const { services: svc, config, metrics } = deps;
  const lastRateAudit = new Map<string, { at: number; suppressed: number }>();

  const ctx: HttpContext = {
    deps,
    svc,
    config,
    logger,

    clientIp: (req) => clientIp(req),

    audit(req, input) {
      svc.audit.append({
        ...input,
        actorUserId:
          input.actorUserId !== undefined ? input.actorUserId : (req.auth?.user.id ?? null),
        ip: input.ip ?? clientIp(req),
      });
    },

    refuse(req, scope, retryAfterSec) {
      metrics.authRateLimited.inc({ scope });
      const ip = clientIp(req);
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
      const r = svc.rateLimiters.publicIp.hit(clientIp(req));
      if (!r.allowed) ctx.refuse(req, "public_ip", r.retryAfterSec);
    },

    sensitive(req, userId) {
      const ip = clientIp(req);
      const key = loginPairKey(ip, `~sensitive:${userId}`);
      const limiter = svc.rateLimiters.loginPair;
      const r = limiter.check(key);
      if (!r.allowed) ctx.refuse(req, "sensitive", r.retryAfterSec);
      return {
        fail: () => void limiter.hit(key),
        undo: () => limiter.release(key),
        ok: () => limiter.reset(key),
      };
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
        reply.header("set-cookie", sessionCookie(token, maxAge, config.auth.cookieSecure));
      } else {
        // Devices have no cookie jar: the bearer token is returned once, in the body.
        body.token = token;
      }
      return { mfaSetupRequired, body };
    },

    clearCookie(reply) {
      reply.header("set-cookie", clearSessionCookie(config.auth.cookieSecure));
    },

    link(path) {
      if (config.publicUrl) return `${config.publicUrl}${path}`;
      logger.warn("SB_PUBLIC_URL is not set: cannot build the link, returning the code only");
      return undefined;
    },
  };
  return ctx;
}
