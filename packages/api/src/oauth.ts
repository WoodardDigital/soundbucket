/**
 * Phase 9a: scopes, consent and connection shapes for SoundBucket as an OAuth authorization server
 * for its MCP endpoint. `/oauth/*` endpoints use plain OAuth bodies and are not described here.
 */
import { z } from "zod";
import { PasskeyProof } from "./passkeys.js";

export const OAUTH_SCOPES = [
  "library:read",
  "library:write",
  "requests",
  "admin:read",
  "admin:write",
] as const;
export const OAuthScope = z.enum(OAUTH_SCOPES);
export type OAuthScope = z.infer<typeof OAuthScope>;

export const ADMIN_OAUTH_SCOPES: readonly OAuthScope[] = ["admin:read", "admin:write"];
export const isAdminScope = (s: string): boolean => (ADMIN_OAUTH_SCOPES as string[]).includes(s);

/** `GET /api/oauth/requests/:id`: what the consent screen renders. */
export const OAuthRequestView = z.object({
  id: z.string(),
  clientName: z.string(),
  /** `metadata`: a Client ID Metadata Document client (identity = its client_id URL host); `dynamic`: self-registered, unverified. */
  clientKind: z.enum(["metadata", "dynamic"]),
  /** Host of the client_id URL for metadata-document clients; null for self-registered clients. */
  clientHost: z.string().nullable(),
  /** Host (with port) of the redirect URI the client will be sent back to. */
  redirectHost: z.string(),
  /** Scopes the client asked for, filtered for this user (admin scopes dropped for members). */
  scopes: z.array(OAuthScope),
  /** `library:read` is always granted; the others can be unticked. */
  requiredScopes: z.array(OAuthScope),
  /** A fresh TOTP or recovery code (or a passkey) is required when an admin scope is granted. */
  totpRequiredForAdminScopes: z.boolean(),
  /**
   * The user has a passkey that works here, so `passkey` may be sent in place of the code.
   * Absent on older servers (treat as false).
   */
  passkeyAllowedForAdminScopes: z.boolean().optional(),
  /** The user already has a connection for this client (re-consenting updates it). */
  reconnect: z.boolean(),
});
export type OAuthRequestView = z.infer<typeof OAuthRequestView>;

/** `POST /api/oauth/consent`. */
export const OAuthConsentBody = z
  .object({
    request: z.string().min(1).max(200),
    scopes: z.array(z.string().max(64)).max(16).default([]),
    approve: z.boolean(),
    totpCode: z.string().min(1).max(32).optional(),
    recoveryCode: z.string().min(1).max(64).optional(),
    /** A fresh passkey assertion (`POST /api/me/passkeys/step-up`), in place of either code. */
    passkey: PasskeyProof.optional(),
  })
  .strict();
export type OAuthConsentBody = z.infer<typeof OAuthConsentBody>;

export const OAuthConsentResponse = z.object({ redirectUrl: z.string() });
export type OAuthConsentResponse = z.infer<typeof OAuthConsentResponse>;

export const OAuthConnection = z.object({
  id: z.string(),
  clientName: z.string(),
  clientKind: z.enum(["metadata", "dynamic"]),
  /** Host of the client_id URL for metadata-document clients; null otherwise. */
  clientHost: z.string().nullable(),
  scopes: z.array(z.string()),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
});
export type OAuthConnection = z.infer<typeof OAuthConnection>;
export const OAuthConnectionsResponse = z.object({ connections: z.array(OAuthConnection) });
export type OAuthConnectionsResponse = z.infer<typeof OAuthConnectionsResponse>;

export const AdminOAuthConnection = OAuthConnection.extend({
  userId: z.string(),
  username: z.string(),
});
export type AdminOAuthConnection = z.infer<typeof AdminOAuthConnection>;
export const AdminOAuthConnectionsResponse = z.object({
  connections: z.array(AdminOAuthConnection),
});
export type AdminOAuthConnectionsResponse = z.infer<typeof AdminOAuthConnectionsResponse>;
