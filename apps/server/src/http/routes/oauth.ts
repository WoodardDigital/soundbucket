import {
  isAdminScope,
  OAuthConsentBody,
  type OAuthConsentResponse,
  type OAuthRequestView,
  type OAuthScope,
} from "@soundbucket/api";
import type { FastifyReply, FastifyRequest } from "fastify";
import { requireUser } from "../../auth/authorize.js";
import { DecryptError } from "../../auth/crypto.js";
import {
  type AdminModeInput,
  adminScopeAllowed,
  OAuthError,
  OAuthReuseError,
  offerableScopes,
  redirectUriMatches,
  sanitizeClientName,
  validCodeChallenge,
  validRedirectUri,
} from "../../auth/oauth.js";
import { hasUsablePasskey, verifyPasskeyProof } from "../../auth/step-up.js";
import type { OAuthClient } from "../../db/schema.js";
import type { LidarrService } from "../../lidarr/service.js";
import { authenticateMcp, mcpResourceUrl, PRM_PATH, sendUnauthorized } from "../../mcp/auth.js";
import { type ClientMetadataResolver, isMetadataClientId } from "../../mcp/client-metadata.js";
import { createPendingRequests } from "../../mcp/pending.js";
import { createMcpRuntime, handleMcpPost } from "../../mcp/server.js";
import type { McpEnv, MediaDeps } from "../../mcp/tools/common.js";
import type { HttpContext } from "../context.js";
import { readSessionCookie } from "../cookies.js";
import { HttpError, notFound, parse } from "../errors.js";
import { type HttpApp, totpRequired } from "../session.js";

const MAX_NAME = 100;
const MAX_REDIRECT_URIS = 5;

type Params = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** `redirect_uri?error=...&state=...&iss=...` (RFC 9207 adds `iss`). */
function errorRedirect(
  redirectUri: string,
  issuer: string,
  error: string,
  description: string,
  state: string | undefined,
): string {
  const u = new URL(redirectUri);
  u.searchParams.set("error", error);
  u.searchParams.set("error_description", description);
  if (state !== undefined) u.searchParams.set("state", state);
  u.searchParams.set("iss", issuer);
  return u.href;
}

export interface OAuthRouteOptions {
  publicUrl: string;
  adminEnabled: () => AdminModeInput;
  metadata: ClientMetadataResolver;
  /** What the MCP tools run on (phase 9b). */
  mcp: {
    media: MediaDeps | undefined;
    lidarr: LidarrService | null;
    readiness: McpEnv["readiness"];
    version: string;
  };
}

/**
 * Phase 9a: the OAuth authorization server for the MCP endpoint and a placeholder `/mcp` that
 * 9b replaces. Only mounted when `SB_MCP=on`.
 */
export function oauthRoutes(app: HttpApp, h: HttpContext, opts: OAuthRouteOptions): void {
  const { svc } = h;
  const { publicUrl } = opts;
  const resource = mcpResourceUrl(publicUrl);
  const pending = createPendingRequests(svc.now);
  const metrics = h.deps.metrics;
  const pub = { config: { public: true } };

  // Form bodies are accepted on `/oauth/*` only; anywhere else they stay a 415 as before.
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string", bodyLimit: 32 * 1024 },
    (req, body, done) => {
      if (!(req.routeOptions.url ?? "").startsWith("/oauth/")) {
        const err = Object.assign(new Error("unsupported media type"), { statusCode: 415 });
        done(err, undefined);
        return;
      }
      const out: Record<string, string> = {};
      for (const [k, v] of new URLSearchParams(body as string)) if (!(k in out)) out[k] = v;
      done(null, out);
    },
  );

  // --- discovery -------------------------------------------------------------------------------

  const scopesSupported = (): OAuthScope[] =>
    (
      ["library:read", "library:write", "requests", "admin:read", "admin:write"] as OAuthScope[]
    ).filter((s) => adminScopeAllowed(s, opts.adminEnabled()));

  const protectedResource = async (_req: FastifyRequest, reply: FastifyReply) => {
    void reply.header("cache-control", "public, max-age=300");
    return {
      resource,
      authorization_servers: [publicUrl],
      scopes_supported: scopesSupported(),
      bearer_methods_supported: ["header"],
      resource_name: "SoundBucket",
    };
  };
  app.get(PRM_PATH, pub, protectedResource);
  app.get(`${PRM_PATH}/mcp`, pub, protectedResource);

  app.get("/.well-known/oauth-authorization-server", pub, async (_req, reply) => {
    void reply.header("cache-control", "public, max-age=300");
    return {
      issuer: publicUrl,
      authorization_endpoint: `${publicUrl}/oauth/authorize`,
      token_endpoint: `${publicUrl}/oauth/token`,
      registration_endpoint: `${publicUrl}/oauth/register`,
      revocation_endpoint: `${publicUrl}/oauth/revoke`,
      scopes_supported: scopesSupported(),
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  });

  // --- dynamic client registration (RFC 7591) --------------------------------------------------

  app.post("/oauth/register", pub, async (req, reply) => {
    const r = svc.rateLimiters.oauthRegister.hit(h.rateKey(req));
    if (!r.allowed) h.refuse(req, "oauth_register", r.retryAfterSec);
    const b = (req.body ?? {}) as Params;
    const uris = b.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length < 1 ||
      uris.length > MAX_REDIRECT_URIS ||
      !uris.every((u): u is string => typeof u === "string" && validRedirectUri(u))
    ) {
      throw new OAuthError(
        "invalid_redirect_uri",
        "redirect_uris must hold 1 to 5 https URIs (or http://localhost / http://127.0.0.1 with any port)",
      );
    }
    const name = b.client_name === undefined ? "Unnamed app" : b.client_name;
    if (typeof name !== "string" || sanitizeClientName(name) === "" || name.length > MAX_NAME) {
      throw new OAuthError(
        "invalid_client_metadata",
        `client_name must be 1 to ${MAX_NAME} characters`,
      );
    }
    const method = b.token_endpoint_auth_method ?? "none";
    if (method !== "none" || "client_secret" in b) {
      throw new OAuthError(
        "invalid_client_metadata",
        "only public clients are supported: token_endpoint_auth_method must be none",
      );
    }
    const grantTypes = b.grant_types ?? ["authorization_code", "refresh_token"];
    if (
      !Array.isArray(grantTypes) ||
      !grantTypes.every((g) => g === "authorization_code" || g === "refresh_token")
    ) {
      throw new OAuthError(
        "invalid_client_metadata",
        "grant_types may only be authorization_code and refresh_token",
      );
    }
    const responseTypes = b.response_types ?? ["code"];
    if (!Array.isArray(responseTypes) || !responseTypes.every((t) => t === "code")) {
      throw new OAuthError("invalid_client_metadata", "response_types may only be code");
    }
    const client = svc.oauth.registerClient({ name: sanitizeClientName(name), redirectUris: uris });
    metrics.oauth?.registrations.inc({ kind: "dcr" });
    h.audit(req, {
      action: "oauth.client_registered",
      actorUserId: null,
      details: { kind: "dcr", clientId: client.id, name: client.name },
    });
    return reply
      .code(201)
      .header("cache-control", "no-store")
      .send({
        client_id: client.id,
        client_id_issued_at: Math.floor(client.createdAt / 1000),
        client_name: client.name,
        redirect_uris: uris,
        grant_types: grantTypes,
        response_types: responseTypes,
        token_endpoint_auth_method: "none",
      });
  });

  // --- authorization request -------------------------------------------------------------------

  /** The registered client for an authorization request: a stored (DCR) client or a metadata document. */
  async function resolveClient(clientId: string, req: FastifyRequest): Promise<OAuthClient> {
    if (isMetadataClientId(clientId)) {
      // Unauthenticated and it makes the server fetch an attacker-named URL: limit it per IP.
      // A client already on file does not count (its document is cached; a refresh is rare).
      if (!svc.oauth.getClient(clientId)) {
        const r = svc.rateLimiters.oauthMetadata.hit(h.rateKey(req));
        if (!r.allowed) h.refuse(req, "oauth_metadata", r.retryAfterSec);
      }
      const doc = await opts.metadata.resolve(clientId);
      const known = svc.oauth.getClient(clientId);
      // Unauthenticated: write the row only when it is new or its document changed.
      if (
        known &&
        known.name === (sanitizeClientName(doc.name) || new URL(clientId).hostname) &&
        known.redirectUrisJson === JSON.stringify(doc.redirectUris) &&
        known.metadataUrl === clientId
      ) {
        return known;
      }
      const client = svc.oauth.upsertMetadataClient({
        url: clientId,
        name: doc.name,
        redirectUris: doc.redirectUris,
      });
      if (!known) {
        metrics.oauth?.registrations.inc({ kind: "cimd" });
        h.audit(req, {
          action: "oauth.client_registered",
          actorUserId: null,
          details: { kind: "cimd", clientId, name: client.name },
        });
      }
      return client;
    }
    const client = svc.oauth.getClient(clientId);
    if (!client) throw new OAuthError("invalid_client", "unknown client_id");
    return client;
  }

  app.get("/oauth/authorize", pub, async (req, reply) => {
    const q = (req.query ?? {}) as Params;
    const clientId = str(q.client_id);
    const redirectUri = str(q.redirect_uri);
    if (!clientId) throw new OAuthError("invalid_request", "client_id is required");
    const client = await resolveClient(clientId, req);
    if (!redirectUri) throw new OAuthError("invalid_request", "redirect_uri is required");
    if (!redirectUriMatches(svc.oauth.redirectUris(client), redirectUri)) {
      // Never redirect to an address the client did not register.
      throw new OAuthError("invalid_request", "redirect_uri is not registered for this client");
    }

    const state = str(q.state);
    const fail = (error: string, description: string) =>
      reply
        .code(302)
        .header("cache-control", "no-store")
        .redirect(errorRedirect(redirectUri, publicUrl, error, description, state));
    if (q.response_type !== "code") {
      return fail("unsupported_response_type", "response_type must be code");
    }
    const challenge = str(q.code_challenge);
    if (!challenge || !validCodeChallenge(challenge)) {
      return fail("invalid_request", "code_challenge is required (S256, base64url, 43 characters)");
    }
    if (q.code_challenge_method !== "S256") {
      return fail("invalid_request", "code_challenge_method must be S256");
    }
    if (q.resource !== resource) {
      return fail("invalid_target", `resource must be ${resource}`);
    }

    // Signed in? Only a normal cookie session counts: not a device token, not a restricted session.
    const cookie = readSessionCookie(req.headers.cookie)?.token;
    const resolved = cookie ? svc.sessions.resolve(cookie, { ip: h.clientIp(req) }) : null;
    const restricted =
      resolved !== null &&
      (resolved.session.mfaPending ||
        (resolved.user.totpEnabledAt === null &&
          totpRequired(resolved.user, h.config.auth.requireTotp)));
    if (!resolved || restricted) {
      const next = encodeURIComponent(req.url);
      return reply
        .code(302)
        .header("cache-control", "no-store")
        .redirect(`${publicUrl}/login?next=${next}`);
    }

    const scopes = offerableScopes(str(q.scope), resolved.user, opts.adminEnabled());
    const request = pending.create({
      userId: resolved.user.id,
      clientId: client.id,
      clientName: client.name,
      redirectUri,
      codeChallenge: challenge,
      resource,
      state,
      scopes,
    });
    return reply
      .code(302)
      .header("cache-control", "no-store")
      .redirect(`${publicUrl}/connect/authorize?request=${encodeURIComponent(request.id)}`);
  });

  // --- consent (cookie session only) -----------------------------------------------------------

  function cookieUser(req: FastifyRequest) {
    const auth = requireUser(req);
    if (req.auth?.via !== "cookie") {
      throw new HttpError(403, "cookie_session_required", "approve connections from the web app");
    }
    return auth;
  }

  /** The caller's own live request; someone else's id looks exactly like a missing one. */
  function ownRequest(req: FastifyRequest, id: string) {
    const { user } = cookieUser(req);
    const p = pending.get(id);
    if (!p || p.userId !== user.id) throw notFound("authorization request", "request_not_found");
    return { user, p };
  }

  app.get<{ Params: { id: string } }>(
    "/api/oauth/requests/:id",
    async (req): Promise<OAuthRequestView> => {
      const { user, p } = ownRequest(req, req.params.id);
      const scopes = offerableScopes(p.scopes, user, opts.adminEnabled());
      return {
        id: p.id,
        clientName: p.clientName,
        clientKind: isMetadataClientId(p.clientId) ? "metadata" : "dynamic",
        clientHost: isMetadataClientId(p.clientId) ? new URL(p.clientId).host : null,
        redirectHost: new URL(p.redirectUri).host,
        scopes,
        requiredScopes: ["library:read"],
        totpRequiredForAdminScopes: scopes.some(isAdminScope),
        passkeyAllowedForAdminScopes: hasUsablePasskey(h, user.id),
        reconnect: svc.oauth.activeGrant(user.id, p.clientId) !== undefined,
      };
    },
  );

  app.post("/api/oauth/consent", async (req): Promise<OAuthConsentResponse> => {
    const body = parse(OAuthConsentBody, req.body);
    const { user, p } = ownRequest(req, body.request);

    if (!body.approve) {
      pending.delete(p.id);
      metrics.oauth?.grants.inc({ result: "denied" });
      h.audit(req, {
        action: "oauth.denied",
        targetUserId: user.id,
        details: { clientId: p.clientId, name: p.clientName },
      });
      return {
        redirectUrl: errorRedirect(
          p.redirectUri,
          publicUrl,
          "access_denied",
          "the user denied the request",
          p.state,
        ),
      };
    }

    // The member can only narrow what the client asked for; library:read stays.
    const offered = new Set(offerableScopes(p.scopes, user, opts.adminEnabled()));
    const chosen = offerableScopes(
      body.scopes.filter((s) => offered.has(s as OAuthScope)),
      user,
      opts.adminEnabled(),
    );

    let stepUp: "totp" | "recovery" | "passkey" | undefined;
    if (chosen.some(isAdminScope) && body.passkey) {
      // A fresh passkey assertion of this cookie session stands in for the code.
      await verifyPasskeyProof(h, req, user, body.passkey, "oauth_consent");
      stepUp = "passkey";
    } else if (chosen.some(isAdminScope)) {
      if (user.totpEnabledAt === null) {
        throw new HttpError(
          403,
          "totp_required",
          hasUsablePasskey(h, user.id)
            ? "confirm with your passkey to grant administrator access"
            : "set up two-factor authentication or a passkey before granting administrator access",
        );
      }
      if ((body.totpCode === undefined) === (body.recoveryCode === undefined)) {
        throw new HttpError(
          403,
          "totp_required",
          "a fresh two-factor code (or a recovery code or a passkey) is required for administrator scopes",
        );
      }
      const viaRecovery = body.recoveryCode !== undefined;
      const totpGuard = viaRecovery ? undefined : h.totpAccount(req, user.id);
      let ok = false;
      try {
        ok = viaRecovery
          ? svc.mfa.consumeRecoveryCode(user.id, body.recoveryCode ?? "")
          : svc.mfa.verifyCode(user.id, body.totpCode ?? "");
      } catch (err) {
        if (!(err instanceof DecryptError)) throw err;
        h.logger.error(
          { userId: user.id },
          "TOTP secret cannot be decrypted (SB_SECRET_KEY changed?)",
        );
      }
      if (!ok) {
        totpGuard?.fail();
        h.audit(req, {
          action: "mfa.fail",
          targetUserId: user.id,
          details: { method: viaRecovery ? "recovery" : "totp", purpose: "oauth_consent" },
        });
        throw new HttpError(403, "invalid_code", "invalid code");
      }
      stepUp = viaRecovery ? "recovery" : "totp";
      if (viaRecovery) {
        h.audit(req, {
          action: "recovery.use",
          targetUserId: user.id,
          details: { remaining: svc.mfa.remainingRecoveryCodes(user.id), purpose: "oauth_consent" },
        });
      }
    }

    pending.delete(p.id);
    const grant = svc.oauth.grant(user.id, p.clientId, chosen);
    const code = svc.oauth.issueCode({
      grantId: grant.id,
      redirectUri: p.redirectUri,
      codeChallenge: p.codeChallenge,
      resource: p.resource,
      scopes: chosen,
    });
    metrics.oauth?.grants.inc({ result: "approved" });
    h.audit(req, {
      action: "oauth.granted",
      targetUserId: user.id,
      details: {
        connectionId: grant.id,
        clientId: p.clientId,
        name: p.clientName,
        scopes: chosen,
        ...(stepUp ? { stepUp } : {}),
      },
    });
    const u = new URL(p.redirectUri);
    u.searchParams.set("code", code);
    if (p.state !== undefined) u.searchParams.set("state", p.state);
    u.searchParams.set("iss", publicUrl);
    return { redirectUrl: u.href };
  });

  // --- token and revoke ------------------------------------------------------------------------

  const noStore = (reply: FastifyReply) =>
    reply.header("cache-control", "no-store").header("pragma", "no-cache");

  /** `/oauth/token` and `/oauth/revoke` need no session: limit them per client address. */
  const tokenLimit = (req: FastifyRequest) => {
    const r = svc.rateLimiters.oauthToken.hit(h.rateKey(req));
    if (!r.allowed) h.refuse(req, "oauth_token", r.retryAfterSec);
  };

  app.post("/oauth/token", pub, async (req, reply) => {
    tokenLimit(req);
    const b = (req.body ?? {}) as Params;
    const grantType = str(b.grant_type);
    const clientId = str(b.client_id);
    if (!grantType) throw new OAuthError("invalid_request", "grant_type is required");
    if (!clientId)
      throw new OAuthError("invalid_request", "client_id is required (public clients)");
    const client = svc.oauth.getClient(clientId);
    if (!client) throw new OAuthError("invalid_client", "unknown client_id", 401);

    const onReuse = (e: unknown): never => {
      if (e instanceof OAuthReuseError) {
        metrics.oauth?.refreshReuse.inc();
        const g = svc.oauth.getGrant(e.grantId);
        h.audit(req, {
          action: "oauth.refresh_reuse",
          actorUserId: null,
          targetUserId: g?.userId ?? null,
          details: { connectionId: e.grantId, clientId, kind: e.kind },
        });
      }
      throw e;
    };

    let issued: ReturnType<typeof svc.oauth.refresh>;
    if (grantType === "authorization_code") {
      const code = str(b.code);
      const verifier = str(b.code_verifier);
      const redirectUri = str(b.redirect_uri);
      if (!code || !verifier || !redirectUri) {
        throw new OAuthError(
          "invalid_request",
          "code, code_verifier and redirect_uri are required",
        );
      }
      try {
        issued = svc.oauth.exchangeCode({
          code,
          clientId,
          redirectUri,
          verifier,
          resource: str(b.resource),
        });
      } catch (e) {
        return onReuse(e);
      }
    } else if (grantType === "refresh_token") {
      const token = str(b.refresh_token);
      if (!token) throw new OAuthError("invalid_request", "refresh_token is required");
      try {
        issued = svc.oauth.refresh({ token, clientId });
      } catch (e) {
        return onReuse(e);
      }
    } else {
      throw new OAuthError("unsupported_grant_type", "use authorization_code or refresh_token");
    }
    metrics.oauth?.tokens.inc({ grant_type: grantType });
    const t = issued.tokens;
    return noStore(reply).send({
      access_token: t.accessToken,
      token_type: "Bearer",
      expires_in: t.expiresIn,
      refresh_token: t.refreshToken,
      scope: t.scope,
    });
  });

  app.post("/oauth/revoke", pub, async (req, reply) => {
    tokenLimit(req);
    const b = (req.body ?? {}) as Params;
    const token = str(b.token);
    if (!token) throw new OAuthError("invalid_request", "token is required");
    const hit = svc.oauth.revokeToken(token, str(b.client_id));
    if (hit) {
      const g = svc.oauth.getGrant(hit.grantId);
      h.audit(req, {
        action: "oauth.revoked",
        actorUserId: null,
        targetUserId: g?.userId ?? null,
        details: { connectionId: hit.grantId, by: "token" },
      });
    }
    // RFC 7009: the same answer whether or not the token existed.
    return noStore(reply).send({});
  });

  // --- /mcp (phase 9b): the MCP server, run as the connected member ------------------------------

  const runtime = createMcpRuntime(
    {
      h,
      media: opts.mcp.media,
      lidarr: opts.mcp.lidarr,
      readiness: opts.mcp.readiness,
      version: opts.mcp.version,
      publicUrl,
      adminEnabled: opts.adminEnabled,
      startedAt: svc.now(),
    },
    svc.now,
    metrics?.mcp ? { mcp: metrics.mcp } : undefined,
  );

  app.route({
    method: ["GET", "POST", "DELETE"],
    url: "/mcp",
    config: { public: true },
    handler: async (req, reply) => {
      const auth = authenticateMcp(req, svc.oauth);
      if (!auth) {
        const hadToken = /^Bearer\s+\S+/i.test(req.headers.authorization ?? "");
        return sendUnauthorized(
          reply,
          publicUrl,
          hadToken
            ? {
                error: "invalid_token",
                description: "the access token is invalid, expired or revoked",
              }
            : {},
        );
      }
      // Stateless Streamable HTTP: only POST carries JSON-RPC. There is no server-initiated stream
      // (GET) and no session to end (DELETE).
      if (req.method !== "POST") {
        return reply
          .code(405)
          .header("allow", "POST")
          .send({
            error: { code: "method_not_allowed", message: "this MCP endpoint only accepts POST" },
          });
      }
      await handleMcpPost(runtime, auth, req, reply, h.clientIp(req));
      return reply;
    },
  });
}
