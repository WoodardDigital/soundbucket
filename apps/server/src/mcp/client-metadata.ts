import type { Clock } from "../auth/clock.js";
import { OAuthError, sanitizeClientName, validRedirectUri } from "../auth/oauth.js";
import type { Logger } from "../lib/logger.js";
import { createSafeFetch, FetchError, readAll, type SafeFetch } from "../podcasts/safe-fetch.js";

const MAX_BYTES = 16 * 1024;
const TIMEOUT_MS = 5000;
const CACHE_MS = 24 * 3_600_000;
const MAX_CLIENT_NAME = 100;
const MAX_REDIRECT_URIS = 5;

export interface ClientMetadata {
  name: string;
  redirectUris: string[];
}

/** The SSRF-guarded client used for metadata documents: https only, ports 443 only. */
export function defaultMetadataFetch(version = "dev"): SafeFetch {
  return createSafeFetch({
    userAgent: `SoundBucket/${version} (oauth client metadata)`,
    httpsOnly: true,
  });
}

/** A `client_id` that names a metadata document: https, with a path, no fragment or credentials. */
export function isMetadataClientId(id: string): boolean {
  let u: URL;
  try {
    u = new URL(id);
  } catch {
    return false;
  }
  return (
    u.protocol === "https:" &&
    u.pathname.length > 1 &&
    !u.hash &&
    !u.username &&
    !u.password &&
    u.href === id
  );
}

/**
 * Fetches and validates OAuth Client ID Metadata Documents, caching each for 24 hours (also
 * the failures, briefly, so a broken client cannot make the server fetch on every request).
 */
export function createClientMetadataResolver(opts: {
  fetch: SafeFetch;
  now: Clock;
  /** Where the real reason for a failed fetch goes: never into the (unauthenticated) response. */
  logger?: Logger;
}) {
  const cache = new Map<string, { at: number; value: ClientMetadata | null }>();
  const FAIL_CACHE_MS = 30_000;

  /** One message whatever went wrong on the network, so the response is no probe of internal addresses. */
  const FETCH_FAILED = "client metadata document could not be fetched";

  async function load(url: string): Promise<ClientMetadata> {
    let res: Awaited<ReturnType<SafeFetch>>;
    try {
      res = await opts.fetch({
        url,
        purpose: "oauth",
        maxBytes: MAX_BYTES,
        totalTimeoutMs: TIMEOUT_MS,
        connectTimeoutMs: TIMEOUT_MS,
        headersTimeoutMs: TIMEOUT_MS,
        maxRedirects: 2,
        headers: { accept: "application/json" },
      });
    } catch (err) {
      const why = err instanceof FetchError ? err.code : "error";
      opts.logger?.info({ url, why }, "oauth client metadata fetch failed");
      throw new OAuthError("invalid_client", FETCH_FAILED);
    }
    if (res.status !== 200) {
      res.destroy();
      opts.logger?.info({ url, status: res.status }, "oauth client metadata fetch failed");
      throw new OAuthError("invalid_client", FETCH_FAILED);
    }
    let text: string;
    try {
      text = (await readAll(res)).toString("utf8");
    } catch (err) {
      const why = err instanceof FetchError ? err.code : "error";
      opts.logger?.info({ url, why }, "oauth client metadata read failed");
      throw new OAuthError("invalid_client", FETCH_FAILED);
    }
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new OAuthError("invalid_client", "client metadata document is not JSON");
    }
    if (typeof doc !== "object" || doc === null) {
      throw new OAuthError("invalid_client", "client metadata document is not an object");
    }
    const d = doc as Record<string, unknown>;
    if (d.client_id !== url) {
      throw new OAuthError("invalid_client", "client metadata client_id does not match its URL");
    }
    if ("client_secret" in d || (d.token_endpoint_auth_method ?? "none") !== "none") {
      throw new OAuthError(
        "invalid_client",
        "only public clients (no client authentication) are supported",
      );
    }
    const uris = d.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length < 1 ||
      uris.length > MAX_REDIRECT_URIS ||
      !uris.every((u): u is string => typeof u === "string" && validRedirectUri(u))
    ) {
      throw new OAuthError(
        "invalid_client",
        "client metadata redirect_uris must be 1 to 5 https (or http://localhost) URIs",
      );
    }
    const rawName = typeof d.client_name === "string" ? sanitizeClientName(d.client_name) : "";
    const name = (rawName || new URL(url).hostname).slice(0, MAX_CLIENT_NAME);
    return { name, redirectUris: uris };
  }

  return {
    async resolve(url: string): Promise<ClientMetadata> {
      const t = opts.now();
      const hit = cache.get(url);
      if (hit && t - hit.at < (hit.value ? CACHE_MS : FAIL_CACHE_MS)) {
        if (hit.value) return hit.value;
        throw new OAuthError("invalid_client", "client metadata document is not usable");
      }
      try {
        const value = await load(url);
        cache.set(url, { at: t, value });
        if (cache.size > 500) cache.delete(cache.keys().next().value as string);
        return value;
      } catch (err) {
        cache.set(url, { at: t, value: null });
        throw err;
      }
    },
    clear: () => cache.clear(),
  };
}

export type ClientMetadataResolver = ReturnType<typeof createClientMetadataResolver>;
