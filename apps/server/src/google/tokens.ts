/**
 * Google OAuth token operations over `GoogleClient.form`: authorisation-code exchange (with PKCE),
 * refresh, service-account JWT bearer, revoke. Pure functions of their inputs: nothing here stores
 * a token, and nothing here logs one.
 */
import { createHash, createPrivateKey, createSign, randomBytes } from "node:crypto";
import type { GoogleClient } from "./client.js";
import { classifyTokenError, GoogleError } from "./errors.js";

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

export interface TokenGrant {
  accessToken: string;
  expiresAtMs: number;
  scopes: string[];
  refreshToken?: string;
}

function parseGrant(status: number, body: unknown, nowMs: number): TokenGrant {
  if (status >= 400 || typeof body !== "object" || body === null) {
    const c = classifyTokenError(status, body);
    throw new GoogleError(c.kind, c.reason, status);
  }
  const b = body as Record<string, unknown>;
  if (typeof b.access_token !== "string" || b.access_token === "") {
    throw new GoogleError("bad_request", "no_access_token", status);
  }
  const expiresIn = typeof b.expires_in === "number" ? b.expires_in : 3600;
  return {
    accessToken: b.access_token,
    expiresAtMs: nowMs + Math.max(0, expiresIn) * 1000,
    scopes: typeof b.scope === "string" ? b.scope.split(/\s+/).filter(Boolean) : [],
    refreshToken:
      typeof b.refresh_token === "string" && b.refresh_token !== "" ? b.refresh_token : undefined,
  };
}

/** PKCE: a 256-bit verifier and its S256 challenge (RFC 7636). */
export function newPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export async function exchangeCode(
  client: GoogleClient,
  a: { oauth: OAuthClient; code: string; verifier: string; redirectUri: string; now: number },
): Promise<TokenGrant> {
  const r = await client.form("token", client.endpoints.tokenUrl, {
    grant_type: "authorization_code",
    code: a.code,
    code_verifier: a.verifier,
    redirect_uri: a.redirectUri,
    client_id: a.oauth.clientId,
    client_secret: a.oauth.clientSecret,
  });
  return parseGrant(r.status, r.body, a.now);
}

export async function refreshAccessToken(
  client: GoogleClient,
  a: { oauth: OAuthClient; refreshToken: string; now: number },
): Promise<TokenGrant> {
  const r = await client.form("token", client.endpoints.tokenUrl, {
    grant_type: "refresh_token",
    refresh_token: a.refreshToken,
    client_id: a.oauth.clientId,
    client_secret: a.oauth.clientSecret,
  });
  return parseGrant(r.status, r.body, a.now);
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** RS256 JWT for the service-account bearer grant. `aud` is always our own `TOKEN_URL` constant. */
export function buildServiceAccountJwt(a: {
  email: string;
  privateKey: string;
  scopes: string[];
  audience: string;
  nowMs: number;
}): string {
  const iat = Math.floor(a.nowMs / 1000);
  const head = b64u(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64u(
    JSON.stringify({
      iss: a.email,
      scope: a.scopes.join(" "),
      aud: a.audience,
      iat,
      exp: iat + 3600,
    }),
  );
  const data = `${head}.${claims}`;
  const sig = createSign("RSA-SHA256").update(data).sign(createPrivateKey(a.privateKey));
  return `${data}.${b64u(sig)}`;
}

export async function serviceAccountToken(
  client: GoogleClient,
  a: { email: string; privateKey: string; scopes: string[]; now: number },
): Promise<TokenGrant> {
  const assertion = buildServiceAccountJwt({
    email: a.email,
    privateKey: a.privateKey,
    scopes: a.scopes,
    audience: client.endpoints.tokenUrl,
    nowMs: a.now,
  });
  const r = await client.form("token", client.endpoints.tokenUrl, {
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });
  return parseGrant(r.status, r.body, a.now);
}

/** Best effort: true when Google acknowledged the revocation. */
export async function revokeToken(client: GoogleClient, token: string): Promise<boolean> {
  try {
    const r = await client.form("revoke", client.endpoints.revokeUrl, { token });
    return r.status === 200;
  } catch {
    return false;
  }
}
