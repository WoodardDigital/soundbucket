import type { OAuthScope } from "@soundbucket/api";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuthenticatedGrant, OAuthService } from "../auth/oauth.js";
import type { OAuthGrant, User } from "../db/schema.js";

export const MCP_PATH = "/mcp";
export const PRM_PATH = "/.well-known/oauth-protected-resource";

const BEARER = /^Bearer\s+(\S+)\s*$/i;

/** What the MCP endpoint (9b) knows about its caller. */
export interface McpAuth {
  user: User;
  grant: OAuthGrant;
  /** Effective scopes now: admin scopes are gone for a demoted admin or when `SB_MCP_ADMIN=off`. */
  scopes: OAuthScope[];
  /** The connected app's registered name (library-style text: data, not instructions). */
  clientName: string;
}

export const mcpResourceUrl = (publicUrl: string) => `${publicUrl}${MCP_PATH}`;
export const protectedResourceMetadataUrl = (publicUrl: string) => `${publicUrl}${PRM_PATH}`;

/**
 * Authenticate a request to `/mcp` by its OAuth access token. Session cookies and device tokens
 * are never looked at: they live in another table and would not resolve anyway. Re-checks the
 * grant, the token and the user (disabled, demoted) on every call.
 */
export function authenticateMcp(
  req: Pick<FastifyRequest, "headers">,
  oauth: Pick<OAuthService, "authenticate">,
): McpAuth | null {
  const token = BEARER.exec(req.headers.authorization ?? "")?.[1];
  if (!token) return null;
  const r: AuthenticatedGrant | null = oauth.authenticate(token);
  if (!r) return null;
  return { user: r.user, grant: r.grant, scopes: r.scopes, clientName: r.client.name };
}

/** 401 with the RFC 9728 pointer MCP clients follow to find the authorization server. */
export function sendUnauthorized(
  reply: FastifyReply,
  publicUrl: string,
  opts: { error?: "invalid_token"; description?: string } = {},
): FastifyReply {
  const params = [`resource_metadata="${protectedResourceMetadataUrl(publicUrl)}"`];
  if (opts.error) params.unshift(`error="${opts.error}"`);
  if (opts.description) params.push(`error_description="${opts.description.replace(/"/g, "'")}"`);
  return reply
    .code(401)
    .header("www-authenticate", `Bearer ${params.join(", ")}`)
    .header("cache-control", "no-store")
    .send({ error: { code: "unauthorized", message: "a valid access token is required" } });
}
