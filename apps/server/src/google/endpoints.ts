/**
 * Every Google URL SoundBucket talks to, in one file (PHASE6-SPEC hard rule 1 and 6a.3). Unit tests inject
 * a `GoogleEndpoints` value that points at the fake Drive server on loopback, and that loopback exception
 * exists only in such a value. The local test bed (testbed/) redirects them with the test-only
 * `SB_GOOGLE_*_URL` settings (`googleEndpointsFrom`): still https only, still an exact host allow-list,
 * and private addresses only for the overriding hosts with `SB_GOOGLE_ALLOW_PRIVATE=true`.
 */
import type { SafeFetchDeps } from "../podcasts/safe-fetch.js";
import { type AllowList, EMPTY_ALLOW_LIST, parseAllowList } from "../podcasts/ssrf.js";

export interface GoogleEndpoints {
  /** Opened by the user's browser only; the server never fetches it. */
  authUrl: string;
  tokenUrl: string;
  revokeUrl: string;
  /** Drive v3 REST, no trailing slash. */
  driveApi: string;
  /** Drive v3 upload endpoint, no trailing slash. */
  driveUpload: string;
  /** Exact host names the server may connect to. */
  hosts: readonly string[];
  /** Host suffixes accepted for redirect targets of an allowed host, never for a first request. */
  redirectHostSuffixes: readonly string[];
  /** Tests only: the one loopback port the fake Drive listens on. Absent in production. */
  loopbackPort?: number;
  /**
   * Test bed only (`SB_GOOGLE_ALLOW_PRIVATE=true`): `host:port` entries of overriding (non-Google) hosts
   * that may resolve to private addresses. Never a Google host. Absent in production.
   */
  privateHosts?: readonly string[];
}

export const GOOGLE_HOSTS = ["oauth2.googleapis.com", "www.googleapis.com"] as const;

export const PRODUCTION_ENDPOINTS: GoogleEndpoints = Object.freeze({
  authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  revokeUrl: "https://oauth2.googleapis.com/revoke",
  driveApi: "https://www.googleapis.com/drive/v3",
  driveUpload: "https://www.googleapis.com/upload/drive/v3",
  hosts: GOOGLE_HOSTS,
  // Drive media downloads may redirect to a signed googleusercontent.com URL (verify, 6a.17).
  redirectHostSuffixes: [".googleusercontent.com"],
});

/** `SB_GOOGLE_*_URL` overrides (test bed only). Every value is an absolute https URL. */
export interface GoogleOverrides {
  authUrl?: string;
  tokenUrl?: string;
  revokeUrl?: string;
  driveApi?: string;
  driveUpload?: string;
  /** Let the overriding hosts resolve to private addresses (`SB_GOOGLE_ALLOW_PRIVATE`). */
  allowPrivate?: boolean;
}

/** Lower case, no trailing dots: the form the SSRF allow-list compares (`ssrf.ts` hostOfUrl). */
function normalHost(host: string): string {
  return host.toLowerCase().replace(/\.+$/, "");
}

/** Real Google host names: an override never exempts these from any rule. */
function isGoogleHost(raw: string): boolean {
  const host = normalHost(raw);
  return (
    (GOOGLE_HOSTS as readonly string[]).includes(host) ||
    host === "google.com" ||
    host.endsWith(".google.com") ||
    host.endsWith(".googleapis.com") ||
    host.endsWith(".googleusercontent.com")
  );
}

/**
 * The endpoints for a set of overrides: `PRODUCTION_ENDPOINTS` itself when there are none. The hosts of
 * the overridden server-side URLs (token, revoke, Drive) join the exact host allow-list; the browser-only
 * auth URL is never fetched, so it adds nothing.
 */
export function googleEndpointsFrom(o: GoogleOverrides): GoogleEndpoints {
  const urls = {
    authUrl: o.authUrl,
    tokenUrl: o.tokenUrl,
    revokeUrl: o.revokeUrl,
    driveApi: o.driveApi,
    driveUpload: o.driveUpload,
  };
  if (Object.values(urls).every((v) => v === undefined)) return PRODUCTION_ENDPOINTS;
  const hosts = new Set<string>(PRODUCTION_ENDPOINTS.hosts);
  const extra: string[] = [];
  for (const key of ["tokenUrl", "revokeUrl", "driveApi", "driveUpload"] as const) {
    const v = urls[key];
    if (v === undefined) continue;
    const u = new URL(v);
    const host = normalHost(u.hostname);
    hosts.add(host);
    const entry = `${host}:${u.port || "443"}`;
    if (!isGoogleHost(host) && !extra.includes(entry)) extra.push(entry);
  }
  const strip = (v: string) => v.replace(/\/+$/, "");
  return Object.freeze({
    authUrl: urls.authUrl ?? PRODUCTION_ENDPOINTS.authUrl,
    tokenUrl: urls.tokenUrl ?? PRODUCTION_ENDPOINTS.tokenUrl,
    revokeUrl: urls.revokeUrl ?? PRODUCTION_ENDPOINTS.revokeUrl,
    driveApi: urls.driveApi ? strip(urls.driveApi) : PRODUCTION_ENDPOINTS.driveApi,
    driveUpload: urls.driveUpload ? strip(urls.driveUpload) : PRODUCTION_ENDPOINTS.driveUpload,
    hosts: [...hosts],
    redirectHostSuffixes: PRODUCTION_ENDPOINTS.redirectHostSuffixes,
    ...(o.allowPrivate && extra.length > 0 ? { privateHosts: extra } : {}),
  });
}

/** The scopes Google knows; a request names exactly these, never a caller-supplied string. */
export const SCOPES = {
  file: "https://www.googleapis.com/auth/drive.file",
  readonly: "https://www.googleapis.com/auth/drive.readonly",
  full: "https://www.googleapis.com/auth/drive",
} as const;

/** The transport policy of the Google client: exact hosts, https on 443, nothing private. */
export function googleFetchPolicy(
  endpoints: GoogleEndpoints,
): Pick<
  SafeFetchDeps,
  "allow" | "allowHosts" | "redirectHostSuffixes" | "httpsOnly" | "httpsOnlyStrict"
> {
  let allow: AllowList = EMPTY_ALLOW_LIST;
  if (endpoints.loopbackPort !== undefined) {
    allow = parseAllowList(`127.0.0.1:${endpoints.loopbackPort}`).list;
  } else if (endpoints.privateHosts?.length) {
    // Test bed only: exactly the overriding hosts (never a Google host) may resolve privately.
    allow = parseAllowList(
      endpoints.privateHosts.filter((h) => !isGoogleHost(h.replace(/:\d+$/, ""))).join(","),
    ).list;
  }
  return {
    allow,
    allowHosts: endpoints.hosts,
    redirectHostSuffixes: endpoints.redirectHostSuffixes,
    httpsOnly: true,
    // Only the unit tests' loopback fake may use plain http; the test bed's private hosts stay https:443.
    httpsOnlyStrict: endpoints.loopbackPort === undefined,
  };
}
