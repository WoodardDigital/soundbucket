import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Logger } from "../lib/logger.js";
import type { HttpApp } from "./session.js";

export interface WebOptions {
  /** Built PWA directory. Unset or missing: the server runs API-only. */
  webDir?: string;
  /** Origin of the media bucket endpoint, for the CSP `media-src` (https: when unknown or https). */
  mediaOrigin?: string;
  /** Dev only (SB_DEV_NO_CACHE): `no-store` everywhere and files looked up per request. */
  devNoCache?: boolean;
  logger: Logger;
}

export interface Web {
  /** Not-found handling for non-API GET/HEAD paths without an extension (the SPA fallback). */
  fallback(req: FastifyRequest, reply: FastifyReply): boolean;
}

// `/s/` is the public share page: server-rendered with its own CSP, never the app shell.
const API_LIKE =
  /^\/(?:api(?:\/|$)|s(?:\/|$)|oauth(?:\/|$)|mcp(?:\/|$)|\.well-known(?:\/|$)|healthz$|readyz$|metrics$)/;
const NO_CACHE_FILES = new Set([
  "index.html",
  "service-worker.js",
  "manifest.webmanifest",
  "version.json",
]);

/** `'sha256-...'` sources for the inline (no `src`) scripts of an HTML document. */
export function inlineScriptHashes(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    const body = m[1] ?? "";
    if (body.trim() === "") continue;
    out.push(`'sha256-${createHash("sha256").update(body).digest("base64")}'`);
  }
  return out;
}

/** `scriptHashes`: SvelteKit's static `index.html` boots with one inline script, allowed by hash. */
export function buildCsp(mediaOrigin: string | undefined, scriptHashes: string[] = []): string {
  let media = "https:";
  if (mediaOrigin) {
    try {
      const u = new URL(mediaOrigin);
      // Direct podcast playback needs any https: origin whatever the bucket is; an http: bucket
      // (dev MinIO) is added on top.
      if (u.protocol === "http:") media = `https: ${u.origin}`;
    } catch {
      // keep https:
    }
  }
  return [
    "default-src 'self'",
    "img-src 'self' data: blob:",
    `media-src 'self' blob: ${media}`,
    "style-src 'self' 'unsafe-inline'",
    ["script-src 'self'", ...scriptHashes].join(" "),
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/**
 * Serve the PWA from `webDir`: no-cache for the shell files, immutable for hashed assets, a
 * `index.html` fallback for client-side routes. Returns null (API-only) when there is no web dir.
 */
export function registerWeb(app: HttpApp, opts: WebOptions): Web | null {
  const dir = opts.webDir;
  if (!dir || !existsSync(join(dir, "index.html")) || !statSync(dir).isDirectory()) {
    opts.logger.info({ webDir: dir ?? null }, "no web UI directory found; running API-only");
    return null;
  }
  let hashes: string[] = [];
  try {
    hashes = inlineScriptHashes(readFileSync(join(dir, "index.html"), "utf8"));
  } catch {
    // unreadable index: the CSP stays strict
  }
  const csp = buildCsp(opts.mediaOrigin, hashes);

  const devNoCache = opts.devNoCache === true;

  void app.register(fastifyStatic, {
    root: dir,
    // Dev: resolve files per request so a swapped build dir is served without a restart.
    wildcard: devNoCache,
    // With per-request lookup a directory path ("/") would be a 403; serve the shell instead.
    index: devNoCache ? ["index.html"] : false,
    cacheControl: false,
    setHeaders(reply, path) {
      if (devNoCache) {
        reply.header("cache-control", "no-store");
        return;
      }
      const rel = path
        .slice(dir.length)
        .replace(/^[\\/]+/, "")
        .replace(/\\/g, "/");
      if (NO_CACHE_FILES.has(rel)) reply.header("cache-control", "no-cache");
      else if (rel.startsWith("_app/immutable/")) {
        reply.header("cache-control", "public, max-age=31536000, immutable");
      } else reply.header("cache-control", "public, max-age=3600");
    },
  });

  app.addHook("onSend", async (req, reply) => {
    const route = req.routeOptions.url ?? "";
    // The route pattern too (as in server.ts): the router decodes `/%73/...` to a share route.
    if (
      route.startsWith("/api/") ||
      route.startsWith("/s/") ||
      API_LIKE.test(req.url.split("?", 1)[0] ?? "")
    ) {
      return;
    }
    reply.header("x-content-type-options", "nosniff");
    const type = String(reply.getHeader("content-type") ?? "");
    if (type.startsWith("text/html")) {
      let policy = csp;
      if (devNoCache) {
        // A swapped build changes the inline script hash: recompute it instead of caching it.
        try {
          policy = buildCsp(
            opts.mediaOrigin,
            inlineScriptHashes(readFileSync(join(dir, "index.html"), "utf8")),
          );
        } catch {
          // keep the startup policy
        }
      }
      reply.header("content-security-policy", policy);
      // Older browsers ignore frame-ancestors; the consent screen must never be framed (clickjacking).
      reply.header("x-frame-options", "DENY");
      // Publishers must never see the app's address in the Referer of a direct audio request.
      reply.header("referrer-policy", "no-referrer");
    }
  });

  return {
    fallback(req, reply) {
      if (req.method !== "GET" && req.method !== "HEAD") return false;
      const path = req.url.split("?", 1)[0] ?? "";
      if (API_LIKE.test(path)) return false;
      const last = path.slice(path.lastIndexOf("/") + 1);
      if (last.includes(".")) return false; // a missing asset is a plain 404
      void reply
        .code(200)
        .header("cache-control", devNoCache ? "no-store" : "no-cache")
        .type("text/html; charset=utf-8");
      void (reply as FastifyReply & { sendFile(f: string): FastifyReply }).sendFile("index.html");
      return true;
    },
  };
}
