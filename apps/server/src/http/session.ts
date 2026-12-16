import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Authorizer } from "../auth/authorize.js";
import type { AuthServices } from "../auth/services.js";
import type { Config } from "../config.js";
import type { LibraryKind, Session, User } from "../db/schema.js";
import type { DriveService } from "../drive/index.js";
import type { Logger } from "../lib/logger.js";
import type { Metrics } from "../metrics.js";
import type { SafeFetch } from "../podcasts/safe-fetch.js";
import type { UploadsService } from "../uploads/index.js";
import type { UsageService } from "../usage/service.js";
import { clientIp } from "./client-ip.js";
import { readCookie, SESSION_COOKIE, sessionCookie } from "./cookies.js";
import { forbidden, HttpError, unauthorized } from "./errors.js";

/** Read-only probe of the media bucket (never writes). */
export interface PrefixProbe {
  list(prefix: string): AsyncIterable<{ key: string }>;
}

/** The server instance as built by `buildServer` (pino logger). */
export type HttpApp = FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>;

export interface AuthHttpDeps {
  services: AuthServices;
  config: Pick<Config, "publicUrl" | "auth" | "plays"> &
    Partial<Pick<Config, "mcp" | "androidCertSha256">>;
  media: PrefixProbe;
  metrics: Pick<Metrics, "authLogins" | "authRateLimited" | "clientErrors"> &
    Partial<Pick<Metrics, "oauth" | "mcp">>;
  /** Phase 9a test hooks and wiring for the OAuth endpoints (only used when `SB_MCP=on`). */
  oauth?: { fetch?: SafeFetch; version?: string };
  /** Called after an admin created a library (phase 2 queues its first scan). Must not throw. */
  libraryCreated?: (library: { id: string; kind: LibraryKind }) => void;
  /** Called after a library's book layout changed: the next scan must regroup. Must not throw. */
  libraryLayoutChanged?: (library: { id: string; kind: LibraryKind }) => void;
  /** Phase 5: quotas, availability and user libraries. Absent in tests of the older layers. */
  uploads?: UploadsService;
  /** Phase 6: Google Drive connections. Absent in tests of the older layers. */
  drive?: DriveService;
  /** Admin bandwidth report. Absent in tests of the older layers (the route is then not mounted). */
  usage?: UsageService;
}

export interface AuthContext {
  user: User;
  session: Session;
  /** Where the token came from. Cookie requests are subject to the CSRF rule. */
  via: "cookie" | "bearer";
  /** True when this request slid the idle expiry (the cookie's Max-Age is then refreshed). */
  touched: boolean;
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
  interface FastifyContextConfig {
    /** Reachable without a session (login, setup, invites, ...). */
    public?: boolean;
    /** A fetch-worker route that authenticates itself (`routes/worker.ts`). */
    worker?: boolean;
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const BEARER = /^Bearer\s+(\S+)\s*$/i;

/** Does the policy demand TOTP from this user? */
export function totpRequired(user: Pick<User, "isAdmin">, policy: Config["auth"]["requireTotp"]) {
  return policy === "all" || (policy === "admins" && user.isAdmin);
}

/** Routes an `mfa_pending` session may still use (matched against the route pattern). */
function allowedWhilePending(pattern: string): boolean {
  return (
    pattern === "/api/me" || pattern === "/api/auth/logout" || pattern.startsWith("/api/me/totp/")
  );
}

function originOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const u = new URL(value);
    return u.origin === "null" ? null : u.origin;
  } catch {
    return null;
  }
}

/**
 * CSRF rule for cookie-authenticated, state-changing requests: `Origin` (or `Referer`) must match
 * SB_PUBLIC_URL; without SB_PUBLIC_URL the custom header `X-SoundBucket-Client: web` is required
 * (a cross-site page cannot add it without a CORS preflight, which we never grant).
 */
export function checkCsrf(req: FastifyRequest, publicUrl: string | undefined): void {
  if (publicUrl) {
    const expected = originOf(publicUrl);
    const origin = req.headers.origin;
    const seen = origin !== undefined ? originOf(origin) : originOf(req.headers.referer);
    if (!seen || seen !== expected) {
      throw forbidden("cross-origin request refused", "csrf_rejected");
    }
    return;
  }
  const h = req.headers["x-soundbucket-client"];
  if ((Array.isArray(h) ? h[0] : h)?.toLowerCase() !== "web") {
    throw forbidden("missing X-SoundBucket-Client: web header", "csrf_rejected");
  }
}

/**
 * Session middleware: `request.auth`, bearer-over-cookie precedence, CSRF for cookie sessions,
 * the `mfa_pending` route restriction, and deny-by-default for non-public `/api` routes.
 * Must be registered before the routes it protects.
 */
export function registerSession(app: HttpApp, deps: AuthHttpDeps, authorizer: Authorizer) {
  const { services: svc, config } = deps;
  app.decorateRequest("auth", null);
  app.decorate("authorizer", authorizer);

  app.addHook("onRequest", async (req) => {
    // Decide by the matched route pattern, never the raw URL: the router decodes `%61pi/...` to
    // `/api/...`, so a raw-path check could be skipped. Unmatched URLs fall through to the 404
    // handler without touching the session.
    const pattern = req.routeOptions.url;
    if (!pattern?.startsWith("/api/")) return;
    // Fetch workers authenticate with their own token on their own routes (`routes/worker.ts`): no
    // cookie, no session, no CSRF. A session or MCP token means nothing there, and a worker token
    // means nothing anywhere else (it is not a session, so every other route answers 401).
    // Only routes marked `config.worker` skip the session; any other route under the prefix is
    // refused, so a route added there later cannot end up unauthenticated.
    if (pattern.startsWith("/api/worker/")) {
      if (req.routeOptions.config?.worker === true) return;
      throw unauthorized();
    }
    const isPublic = req.routeOptions.config?.public === true;

    const bearer = BEARER.exec(req.headers.authorization ?? "")?.[1];
    const cookie = readCookie(req.headers.cookie, SESSION_COOKIE);
    // The bearer token wins when both are present, and a bad bearer is not rescued by the cookie.
    const via = bearer ? "bearer" : "cookie";
    const token = bearer ?? cookie;
    if (token) {
      const r = svc.sessions.resolve(token, { ip: clientIp(req) });
      if (r) req.auth = { user: r.user, session: r.session, via, touched: r.touched };
    }

    const auth = req.auth;
    if (auth?.via === "cookie" && !SAFE_METHODS.has(req.method)) {
      checkCsrf(req, config.publicUrl);
    }
    if (!isPublic && !auth) throw unauthorized();
    if (auth && pattern.startsWith("/api/admin/") && !auth.user.isAdmin) {
      throw forbidden("administrator access required", "admin_required");
    }
    if (auth && !isPublic && !allowedWhilePending(pattern)) {
      // Pending flag set at login, or a policy tightened since (then the user is held back too).
      const pending =
        auth.session.mfaPending ||
        (auth.user.totpEnabledAt === null && totpRequired(auth.user, config.auth.requireTotp));
      if (pending) {
        throw new HttpError(
          403,
          "mfa_setup_required",
          "two-factor authentication must be set up first (POST /api/me/totp/begin)",
        );
      }
    }
  });

  // Keep the browser's cookie in step with the sliding server-side expiry.
  app.addHook("onSend", async (req, reply) => {
    const auth = req.auth;
    if (auth?.via === "cookie" && auth.touched && !reply.hasHeader("set-cookie")) {
      const maxAge = (auth.session.idleExpiresAt - auth.session.lastSeenAt) / 1000;
      const token = readCookie(req.headers.cookie, SESSION_COOKIE);
      if (token) reply.header("set-cookie", sessionCookie(token, maxAge, config.auth.cookieSecure));
    }
  });
}
