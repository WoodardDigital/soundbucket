import { createHash, timingSafeEqual } from "node:crypto";
import type { WebConfig } from "@soundbucket/api";
import Fastify, { LogController } from "fastify";
import { createAuthorizer } from "../auth/authorize.js";
import { resolvePasskeyRp } from "../auth/passkey-rp.js";
import type { Db } from "../db/client.js";
import type { Logger } from "../lib/logger.js";
import { createClientMetadataResolver, defaultMetadataFetch } from "../mcp/client-metadata.js";
import type { Metrics } from "../metrics.js";
import type { ReadinessReport } from "./checks.js";
import { clientIp, createClientIpResolver } from "./client-ip.js";
import { createHttpContext } from "./context.js";
import { deviceLabel } from "./device.js";
import { registerErrorHandling } from "./errors.js";
import type { MediaHttpDeps } from "./media.js";
import { adminRoutes } from "./routes/admin.js";
import { authRoutes } from "./routes/auth.js";
import { clientErrorRoutes } from "./routes/client-errors.js";
import { connectionRoutes } from "./routes/connections.js";
import { driveRoutes } from "./routes/drive.js";
import { episodeRoutes } from "./routes/episodes.js";
import { homeRoutes } from "./routes/home.js";
import { itemRoutes } from "./routes/items.js";
import { libraryRoutes } from "./routes/libraries.js";
import { libraryPurgeRoutes } from "./routes/library-purge.js";
import { meRoutes } from "./routes/me.js";
import { musicRoutes } from "./routes/music.js";
import { personalMusicRoutes } from "./routes/music-personal.js";
import { oauthRoutes } from "./routes/oauth.js";
import { passkeyRoutes } from "./routes/passkeys.js";
import { playbackRoutes } from "./routes/playback.js";
import { playlistRoutes } from "./routes/playlists.js";
import { podcastRoutes } from "./routes/podcasts.js";
import { progressRoutes } from "./routes/progress.js";
import { publicRoutes } from "./routes/public.js";
import { type LidarrHttpDeps, requestRoutes } from "./routes/requests.js";
import { scanRoutes } from "./routes/scan.js";
import { sermonRoutes } from "./routes/sermons.js";
import { shareRoutes } from "./routes/shares.js";
import { sharePublicRoutes } from "./routes/shares-public.js";
import { skipRoutes } from "./routes/skip.js";
import { storageRoutes } from "./routes/storage.js";
import { uploadRoutes } from "./routes/uploads.js";
import { workerRoutes } from "./routes/worker.js";
import { youtubeRoutes } from "./routes/youtube.js";
import { type AuthHttpDeps, registerSession } from "./session.js";
import { registerWeb } from "./web.js";

export interface ServerDeps {
  logger: Logger;
  metrics: Pick<Metrics, "registry" | "httpRequestDuration">;
  readiness: () => Promise<ReadinessReport>;
  version: string;
  metricsToken?: string;
  /** Send `Strict-Transport-Security` on every response: only when the public URL is https. */
  hsts?: boolean;
  trustedProxies?: string[];
  /** Header carrying the real client IP (e.g. cf-connecting-ip); honoured only from trusted peers. */
  clientIpHeader?: string;
  /** Users, sessions and library routes (phase 1). Omitted only by tests of the bare server. */
  auth?: AuthHttpDeps;
  /** Browse, playback, progress and scan routes (phase 2). Needs `auth`. */
  media?: MediaHttpDeps & { db: Db };
  /** Phase 7: Lidarr album requests. Absent (or `service: null`) means every phase 7 route is 404. */
  lidarr?: LidarrHttpDeps;
  /** Phase 5: per-route body limit of the part PUT (one chunk). Needs `auth.uploads`. */
  uploadChunkBytes?: number;
  /** Serve the built PWA. `webDir` unset or missing means API-only. */
  web?: { webDir?: string; mediaOrigin?: string; devNoCache?: boolean };
  /** `SB_ANDROID_CERT_SHA256` (normalised): serve `/.well-known/assetlinks.json` when not empty. */
  androidCertSha256?: string[];
}

/** The Android app's package name (its `applicationId`). */
export const ANDROID_PACKAGE = "com.woodarddigital.soundbucket";

/**
 * Digital Asset Links statement: lets the app open this server's links (App Links) and use this
 * server's passkeys and saved sign-ins (Credential Manager), for the configured fingerprints only.
 */
export function assetLinks(fingerprints: string[]) {
  return [
    {
      relation: [
        "delegate_permission/common.handle_all_urls",
        "delegate_permission/common.get_login_creds",
      ],
      target: {
        namespace: "android_app",
        package_name: ANDROID_PACKAGE,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ];
}

export interface RouteInfo {
  method: string;
  url: string;
  /** Marked `config: {public: true}`: reachable without a session. */
  public: boolean;
}

declare module "fastify" {
  interface FastifyInstance {
    routeTable: RouteInfo[];
  }
}

const NO_STORE_PATHS = new Set(["/healthz", "/readyz", "/metrics"]);

const digest = (s: string) => createHash("sha256").update(s).digest();

export function tokenMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer (.+)$/.exec(header ?? "");
  if (!m?.[1]) return false;
  return timingSafeEqual(digest(m[1]), digest(token));
}

/** SPA paths whose last segment is a secret: password-reset tokens, invite codes, share links. */
const SECRET_PATH = /^(\/+(?:reset|invite|s)\/+)[^/]+\/*$/i;

/**
 * The path for the request log, at most 200 characters. The PWA's own routes are unmatched on the
 * server, so `/reset/<token>` and `/invite/<code>` would otherwise be logged with a live secret.
 */
export function maskSecretPath(path: string): string {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path); // `/%72eset/<token>` reaches the same PWA route
  } catch {
    // Malformed escapes: check the raw path only.
  }
  if (SECRET_PATH.test(decoded)) return decoded.replace(SECRET_PATH, "$1[redacted]").slice(0, 200);
  return path.slice(0, 200);
}

/** Build (but do not listen) the Fastify app. */
export function buildServer(deps: ServerDeps) {
  const app = Fastify({
    loggerInstance: deps.logger,
    // We log one line per request ourselves (below), at a level chosen by route.
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: deps.trustedProxies && deps.trustedProxies.length > 0 ? deps.trustedProxies : false,
  });

  app.decorate(
    "resolveClientIp",
    createClientIpResolver({ header: deps.clientIpHeader, trustedProxies: deps.trustedProxies }),
  );

  // Dynamic responses must never be cached by browsers, Cloudflare or other proxies. The PWA's
  // static files get their own cache headers (web.ts). Routes marked `cacheable` set their own
  // `Cache-Control` on success: the item cover (immutable, the URL carries the art hash) and the
  // album-request cover proxy (private, one day, ETag).
  // No includeSubDomains or preload: other services share the parent domain.
  if (deps.hsts) {
    app.addHook("onSend", async (_req, reply) => {
      reply.header("strict-transport-security", "max-age=31536000");
    });
  }

  // Every response, /api byte routes included: member- and publisher-supplied bytes are served
  // from this origin, so a browser must never sniff them into another type.
  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-content-type-options", "nosniff");
  });

  app.addHook("onSend", async (req, reply) => {
    const path = req.url.split("?", 1)[0] ?? "";
    // The route pattern too: the router decodes e.g. `/%61pi/...` to an /api route.
    const route = req.routeOptions.url ?? "";
    if (
      path.startsWith("/api/") ||
      route.startsWith("/api/") ||
      route.startsWith("/oauth/") ||
      route === "/mcp" ||
      NO_STORE_PATHS.has(path)
    ) {
      const exempt = req.routeOptions.config?.cacheable === true && reply.statusCode < 400;
      if (!exempt) reply.header("cache-control", "no-store");
    }
  });

  app.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions.url ?? "unmatched";
    deps.metrics.httpRequestDuration.observe(
      { method: req.method, route, status: String(reply.statusCode) },
      reply.elapsedTime / 1000,
    );
    const quiet = route === "/healthz" || route === "/metrics" || route === "/readyz";
    req.log[quiet ? "debug" : "info"](
      {
        method: req.method,
        route,
        status: reply.statusCode,
        ms: Math.round(reply.elapsedTime),
        ip: clientIp(req),
        user: req.auth?.user.id,
        device: deviceLabel(req.headers["user-agent"]),
        // Unmatched URLs (scanners, typos) have no route pattern, so say what was asked for.
        ...(route === "unmatched" ? { path: maskSecretPath(req.url.split("?", 1)[0] ?? "") } : {}),
      },
      "request",
    );
  });

  // Introspection (tests enumerate admin routes from it): every route registered below.
  const routeTable: RouteInfo[] = [];
  app.decorate("routeTable", routeTable);
  app.addHook("onRoute", (r) => {
    const methods = Array.isArray(r.method) ? r.method : [r.method];
    for (const method of methods) {
      if (method === "HEAD" || method === "OPTIONS") continue;
      routeTable.push({
        method,
        url: r.url,
        public: (r.config as { public?: boolean })?.public === true,
      });
    }
  });

  const web = deps.web ? registerWeb(app, { ...deps.web, logger: deps.logger }) : null;
  registerErrorHandling(app, web);

  if (deps.auth) {
    registerSession(app, deps.auth, createAuthorizer(deps.auth.services.libraries));
    const h = createHttpContext(deps.auth, deps.logger);
    authRoutes(app, h);
    meRoutes(app, h);
    passkeyRoutes(app, h);
    clientErrorRoutes(app, h);
    publicRoutes(app, h);
    libraryRoutes(app, h, deps.media);
    adminRoutes(app, h);
    connectionRoutes(app, h);
    const mcpCfg = deps.auth.config.mcp;
    if (mcpCfg?.enabled && deps.auth.config.publicUrl) {
      oauthRoutes(app, h, {
        publicUrl: deps.auth.config.publicUrl,
        adminEnabled: () => mcpCfg.admin,
        mcp: {
          media: deps.media,
          lidarr: deps.lidarr?.service ?? null,
          readiness: deps.readiness,
          version: deps.version,
        },
        metadata: createClientMetadataResolver({
          fetch:
            deps.auth.oauth?.fetch ??
            defaultMetadataFetch(deps.auth.oauth?.version ?? deps.version),
          now: deps.auth.services.now,
          logger: h.logger,
        }),
      });
    }
    requestRoutes(
      app,
      h,
      deps.lidarr ?? {
        service: null,
        covers: null,
        metrics: { webhooks: { inc: () => undefined } as never },
      },
    );
    const uploadsMounted = Boolean(deps.auth.uploads && deps.uploadChunkBytes);
    if (deps.auth.drive)
      driveRoutes(app, h, deps.auth.drive, {
        libraryCreate: !uploadsMounted,
        libraryDelete: !deps.auth.uploads,
      });
    if (deps.auth.uploads && deps.uploadChunkBytes) {
      uploadRoutes(app, h, deps.auth.uploads, deps.uploadChunkBytes);
    }
    if (deps.auth.uploads) libraryPurgeRoutes(app, h, deps.auth.uploads, deps.auth.drive);
    if (deps.media) {
      itemRoutes(app, h, deps.media);
      sermonRoutes(app, h, deps.media);
      homeRoutes(app, h, deps.media, deps.media.db);
      playbackRoutes(app, h, deps.media);
      musicRoutes(app, h, deps.media);
      playlistRoutes(app, h, deps.media);
      personalMusicRoutes(app, h, deps.media);
      progressRoutes(app, h, deps.media, deps.media.db);
      scanRoutes(app, h, deps.media);
      if (deps.media.shares) {
        const withShares = { ...deps.media, shares: deps.media.shares };
        shareRoutes(app, h, withShares);
        sharePublicRoutes(app, h, withShares);
      }
      storageRoutes(app, h, deps.media.db, deps.media);
      if (deps.media.podcasts) {
        const withPodcasts = { ...deps.media, podcasts: deps.media.podcasts };
        podcastRoutes(app, h, withPodcasts);
        episodeRoutes(app, h, withPodcasts);
        skipRoutes(app, h, withPodcasts);
        youtubeRoutes(app, h, withPodcasts);
        workerRoutes(app, h, withPodcasts);
      }
    }
  }

  // An explicit route (not the static web dir, which does not serve dotfiles), API-only servers too.
  // Unset: no route, so the usual 404.
  const fingerprints = deps.androidCertSha256 ?? [];
  if (fingerprints.length > 0) {
    const body = Buffer.from(JSON.stringify(assetLinks(fingerprints)));
    app.get("/.well-known/assetlinks.json", async (_req, reply) =>
      reply
        .header("content-type", "application/json")
        .header("cache-control", "public, max-age=3600")
        .header("x-content-type-options", "nosniff")
        .send(body),
    );
  }

  app.get("/healthz", async () => ({ status: "ok" }));

  app.get("/readyz", async (req, reply) => {
    const report = await deps.readiness();
    // Only a failed *required* check makes the (single) pod unready; "degraded" stays 200.
    const code = report.status === "unavailable" ? 503 : 200;
    // The detail (tool versions, backup age, storage errors) is for the metrics token only; anyone
    // else, probes included, gets the status and the names of the failing checks.
    if (deps.metricsToken && tokenMatches(req.headers.authorization, deps.metricsToken)) {
      return reply.code(code).send(report);
    }
    const failing = Object.entries(report.checks)
      .filter(([, c]) => !c.ok)
      .map(([name]) => name);
    return reply.code(code).send({ status: report.status, ...(failing.length ? { failing } : {}) });
  });

  app.get("/metrics", async (req, reply) => {
    if (deps.metricsToken && !tokenMatches(req.headers.authorization, deps.metricsToken)) {
      return reply.code(401).header("www-authenticate", "Bearer").send({ error: "unauthorized" });
    }
    return reply
      .header("content-type", deps.metrics.registry.contentType)
      .send(await deps.metrics.registry.metrics());
  });

  // Public: the Android app reads it before sign-in. `passkeys` tells clients whether to offer them.
  const rp = deps.auth
    ? (deps.auth.config.passkeys ??
      resolvePasskeyRp(
        deps.auth.config.publicUrl,
        deps.auth.config.androidCertSha256 ?? [],
        "auto",
      ))
    : null;
  const versionBody = {
    version: deps.version,
    passkeys: rp?.available ? { available: true, rpId: rp.rpId } : { available: false, rpId: null },
  };
  app.get("/api/version", { config: { public: true } }, async () => versionBody);

  // The service worker asks this before deciding whether to cache the app shell (SB_DEV_NO_CACHE).
  app.get(
    "/api/web-config",
    { config: { public: true } },
    async (): Promise<WebConfig> => ({
      devNoCache: deps.web?.devNoCache === true,
    }),
  );

  return app;
}

export type AppServer = ReturnType<typeof buildServer>;
