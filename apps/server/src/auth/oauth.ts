import { createHash, randomUUID } from "node:crypto";
import { OAUTH_SCOPES, type OAuthScope } from "@soundbucket/api";
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { type Db, type DbOrTx, immediate } from "../db/client.js";
import {
  type OAuthClient,
  type OAuthGrant,
  oauthClients,
  oauthCodes,
  oauthGrants,
  oauthTokens,
  type User,
  users,
} from "../db/schema.js";
import type { Clock } from "./clock.js";
import { hashToken, randomToken, safeEqual } from "./crypto.js";

export const ACCESS_TOKEN_TTL_MS = 3_600_000;
export const CODE_TTL_MS = 60_000;
export const REQUEST_TTL_MS = 10 * 60_000;
export const UNUSED_CLIENT_TTL_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;
const REVOKED_GRANT_KEEP_MS = 30 * DAY_MS;
const LAST_USED_TOUCH_MS = 60_000;

/** An OAuth protocol failure, rendered by the `/oauth/*` routes as `{error, error_description}`. */
export class OAuthError extends Error {
  constructor(
    readonly error:
      | "invalid_request"
      | "invalid_client"
      | "invalid_grant"
      | "invalid_scope"
      | "invalid_target"
      | "invalid_client_metadata"
      | "invalid_redirect_uri"
      | "unsupported_grant_type"
      | "unsupported_response_type"
      | "access_denied"
      | "temporarily_unavailable",
    description: string,
    readonly status = 400,
  ) {
    super(description);
    this.name = "OAuthError";
  }
}

/** A used code or a rotated refresh token came back: the grant or family was revoked. */
export class OAuthReuseError extends OAuthError {
  constructor(
    readonly kind: "code" | "refresh",
    readonly grantId: string,
  ) {
    super(
      "invalid_grant",
      kind === "code"
        ? "authorization code already used"
        : "refresh token was already used; the connection must be authorized again",
    );
  }
}

/** Scopes only an administrator can hold (and only while `SB_MCP_ADMIN` allows them). */
const ADMIN_SCOPES = new Set<string>(["admin:read", "admin:write"]);

/** Bidi controls, zero-width marks and C0/C1 controls: none belong in a name shown on a consent screen. */
const UNSAFE_NAME_CHARS = /[\p{Cc}\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/gu;

/** NFKC-normalise, drop bidi/control characters, collapse whitespace. May return "". */
export function sanitizeClientName(raw: string): string {
  return raw.normalize("NFKC").replace(UNSAFE_NAME_CHARS, " ").replace(/\s+/g, " ").trim();
}

/** `SB_MCP_ADMIN` tier; booleans are accepted for older callers (true = on, false = off). */
export type AdminMode = "on" | "read" | "off";
export type AdminModeInput = AdminMode | boolean;
export const normalizeAdminMode = (v: AdminModeInput): AdminMode =>
  v === true ? "on" : v === false ? "off" : v;

/** Whether the server-wide switch allows this admin scope at all. */
export function adminScopeAllowed(scope: string, mode: AdminModeInput): boolean {
  const m = normalizeAdminMode(mode);
  return scope === "admin:read" ? m !== "off" : scope === "admin:write" ? m === "on" : true;
}

/**
 * The scopes a client asked for, narrowed to what this user may be offered. Unknown names are
 * dropped; `library:read` is always present; admin scopes vanish for members and when the server
 * switch is off. `requests` is offered to everyone (the tools check that Lidarr is enabled).
 */
export function offerableScopes(
  requested: string | readonly string[] | undefined,
  user: Pick<User, "isAdmin">,
  adminEnabled: AdminModeInput,
): OAuthScope[] {
  const asked = (typeof requested === "string" ? requested.split(/\s+/) : [...(requested ?? [])])
    .map((s) => s.trim())
    .filter(Boolean);
  const out = new Set<OAuthScope>(["library:read"]);
  for (const s of asked) {
    if (!(OAUTH_SCOPES as readonly string[]).includes(s)) continue;
    if (ADMIN_SCOPES.has(s) && !(user.isAdmin && adminScopeAllowed(s, adminEnabled))) continue;
    out.add(s as OAuthScope);
  }
  // Stable order, as the table in the spec lists them.
  return OAUTH_SCOPES.filter((s) => out.has(s));
}

/** What a token may do right now: the grant's scopes, minus admin scopes the user cannot use today. */
export function effectiveScopes(
  grantScopes: string,
  user: Pick<User, "isAdmin">,
  adminEnabled: AdminModeInput,
): OAuthScope[] {
  return offerableScopes(grantScopes, user, adminEnabled);
}

/** `https`, or `http` on a loopback address (CLI clients), no fragment, no credentials. */
/** Same set of scopes, whatever the order or spacing. */
export function sameScopes(a: string, b: string): boolean {
  const set = (s: string) => [...new Set(s.split(/\s+/).filter(Boolean))].sort().join(" ");
  return set(a) === set(b);
}

export function validRedirectUri(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && isLoopbackHost(u.hostname);
}

const isLoopbackHost = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "[::1]";

/** Exact match; for a loopback `http` URI the port may differ (RFC 8252 section 7.3). */
export function redirectUriMatches(registered: readonly string[], candidate: string): boolean {
  if (registered.includes(candidate)) return true;
  let c: URL;
  try {
    c = new URL(candidate);
  } catch {
    return false;
  }
  if (c.protocol !== "http:" || !isLoopbackHost(c.hostname)) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return (
        u.protocol === "http:" &&
        u.hostname === c.hostname &&
        u.pathname === c.pathname &&
        u.search === c.search
      );
    } catch {
      return false;
    }
  });
}

/** PKCE S256: base64url(SHA-256(verifier)). */
export const pkceChallenge = (verifier: string): string =>
  createHash("sha256").update(verifier, "ascii").digest("base64url");

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
export const validCodeChallenge = (v: string) => CHALLENGE.test(v);

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
}

export interface AuthenticatedGrant {
  user: User;
  grant: OAuthGrant;
  client: OAuthClient;
  /** Effective scopes now (admin scopes already removed for non-admins). */
  scopes: OAuthScope[];
}

export interface OAuthOptions {
  db: Db;
  now: Clock;
  idleDays: number;
  maxDays: number;
  /** `SB_MCP_ADMIN`; tests may flip it. */
  adminEnabled?: () => AdminModeInput;
  onRefreshReuse?: () => void;
}

/**
 * Revoke every OAuth grant and token of a user inside any transaction. Called with the session
 * revocations of disable, password reset, TOTP reset and admin "end all sessions".
 */
export function revokeUserOAuth(db: DbOrTx, userId: string, nowMs: number): number {
  const ids = db
    .select({ id: oauthGrants.id })
    .from(oauthGrants)
    .where(and(eq(oauthGrants.userId, userId), isNull(oauthGrants.revokedAt)))
    .all()
    .map((g) => g.id);
  if (ids.length === 0) return 0;
  db.update(oauthGrants).set({ revokedAt: nowMs }).where(inArray(oauthGrants.id, ids)).run();
  db.update(oauthTokens)
    .set({ revokedAt: nowMs })
    .where(and(inArray(oauthTokens.grantId, ids), isNull(oauthTokens.revokedAt)))
    .run();
  return ids.length;
}

/** Delete expired codes and tokens, long-revoked grants and clients nobody ever used. */
export function pruneOAuth(db: Db, t: number): void {
  db.delete(oauthCodes).where(lt(oauthCodes.expiresAt, t)).run();
  db.delete(oauthTokens)
    .where(
      or(
        lt(oauthTokens.expiresAt, t),
        sql`${oauthTokens.familyExpiresAt} IS NOT NULL AND ${oauthTokens.familyExpiresAt} < ${t}`,
      ),
    )
    .run();
  db.delete(oauthGrants)
    .where(
      sql`${oauthGrants.revokedAt} IS NOT NULL AND ${oauthGrants.revokedAt} < ${t - REVOKED_GRANT_KEEP_MS}`,
    )
    .run();
  db.delete(oauthClients)
    .where(
      and(
        lt(oauthClients.createdAt, t - UNUSED_CLIENT_TTL_MS),
        sql`NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = ${oauthClients.id})`,
      ),
    )
    .run();
}

export function createOAuth(opts: OAuthOptions) {
  const { db, now } = opts;
  const idleMs = opts.idleDays * DAY_MS;
  const maxMs = opts.maxDays * DAY_MS;
  const adminEnabled = (): AdminMode => normalizeAdminMode(opts.adminEnabled?.() ?? true);

  function revokeFamily(tx: DbOrTx, familyId: string, t: number): void {
    tx.update(oauthTokens)
      .set({ revokedAt: t })
      .where(and(eq(oauthTokens.familyId, familyId), isNull(oauthTokens.revokedAt)))
      .run();
  }

  function revokeGrantRow(tx: DbOrTx, grantId: string, t: number): boolean {
    const changed = tx
      .update(oauthGrants)
      .set({ revokedAt: t })
      .where(and(eq(oauthGrants.id, grantId), isNull(oauthGrants.revokedAt)))
      .run().changes;
    tx.update(oauthTokens)
      .set({ revokedAt: t })
      .where(and(eq(oauthTokens.grantId, grantId), isNull(oauthTokens.revokedAt)))
      .run();
    return changed > 0;
  }

  function issuePair(
    tx: DbOrTx,
    grant: OAuthGrant,
    user: User,
    family?: { id: string; expiresAt: number },
  ): TokenSet {
    const t = now();
    const familyId = family?.id ?? randomUUID();
    const familyExpiresAt = family?.expiresAt ?? t + maxMs;
    const access = `sbat_${randomToken(32)}`;
    const refresh = `sbrt_${randomToken(32)}`;
    tx.insert(oauthTokens)
      .values([
        {
          tokenHash: hashToken(access),
          grantId: grant.id,
          kind: "access",
          familyId,
          familyExpiresAt: null,
          expiresAt: t + ACCESS_TOKEN_TTL_MS,
          createdAt: t,
        },
        {
          tokenHash: hashToken(refresh),
          grantId: grant.id,
          kind: "refresh",
          familyId,
          familyExpiresAt,
          expiresAt: Math.min(t + idleMs, familyExpiresAt),
          createdAt: t,
        },
      ])
      .run();
    tx.update(oauthGrants).set({ lastUsedAt: t }).where(eq(oauthGrants.id, grant.id)).run();
    return {
      accessToken: access,
      refreshToken: refresh,
      expiresIn: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      scope: effectiveScopes(grant.scopes, user, adminEnabled()).join(" "),
    };
  }

  const grantAndUser = (tx: DbOrTx, grantId: string) =>
    tx
      .select({ grant: oauthGrants, user: users })
      .from(oauthGrants)
      .innerJoin(users, eq(users.id, oauthGrants.userId))
      .where(eq(oauthGrants.id, grantId))
      .get();

  return {
    // --- clients -----------------------------------------------------------------------------

    getClient(id: string): OAuthClient | undefined {
      return db.select().from(oauthClients).where(eq(oauthClients.id, id)).get();
    },

    /** Dynamic registration (RFC 7591). The caller validated the metadata. */
    registerClient(input: { name: string; redirectUris: string[] }): OAuthClient {
      return db
        .insert(oauthClients)
        .values({
          id: `sbc_${randomToken(18)}`,
          name: sanitizeClientName(input.name) || "Unnamed app",
          redirectUrisJson: JSON.stringify(input.redirectUris),
          createdAt: now(),
        })
        .returning()
        .get();
    },

    /** A Client ID Metadata Document client: the id is its URL. Inserts or refreshes the row. */
    upsertMetadataClient(input: {
      url: string;
      name: string;
      redirectUris: string[];
    }): OAuthClient {
      const values = {
        name: sanitizeClientName(input.name) || new URL(input.url).hostname,
        redirectUrisJson: JSON.stringify(input.redirectUris),
        metadataUrl: input.url,
      };
      return db
        .insert(oauthClients)
        .values({ id: input.url, createdAt: now(), ...values })
        .onConflictDoUpdate({ target: oauthClients.id, set: values })
        .returning()
        .get();
    },

    redirectUris(client: OAuthClient): string[] {
      try {
        const v = JSON.parse(client.redirectUrisJson) as unknown;
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
      } catch {
        return [];
      }
    },

    // --- grants ------------------------------------------------------------------------------

    activeGrant(userId: string, clientId: string): OAuthGrant | undefined {
      return db
        .select()
        .from(oauthGrants)
        .where(
          and(
            eq(oauthGrants.userId, userId),
            eq(oauthGrants.clientId, clientId),
            isNull(oauthGrants.revokedAt),
          ),
        )
        .get();
    },

    /** Create the connection, or update the scopes of the existing one (one per user and client). */
    grant(userId: string, clientId: string, scopes: OAuthScope[]): OAuthGrant {
      return immediate(db, (tx) => {
        const t = now();
        const existing = tx
          .select()
          .from(oauthGrants)
          .where(
            and(
              eq(oauthGrants.userId, userId),
              eq(oauthGrants.clientId, clientId),
              isNull(oauthGrants.revokedAt),
            ),
          )
          .get();
        if (existing) {
          const next = scopes.join(" ");
          // Tokens read their scopes from the grant, so changing them would silently widen (or
          // narrow) every token other installs of this client already hold. Until scopes live on
          // the tokens, a changed consent ends the earlier tokens and codes: only the code issued
          // for this consent carries the new scopes, and other installs connect again.
          if (!sameScopes(existing.scopes, next)) {
            tx.update(oauthTokens)
              .set({ revokedAt: t })
              .where(and(eq(oauthTokens.grantId, existing.id), isNull(oauthTokens.revokedAt)))
              .run();
            tx.update(oauthCodes)
              .set({ usedAt: t })
              .where(and(eq(oauthCodes.grantId, existing.id), isNull(oauthCodes.usedAt)))
              .run();
          }
          return tx
            .update(oauthGrants)
            .set({ scopes: next })
            .where(eq(oauthGrants.id, existing.id))
            .returning()
            .get();
        }
        return tx
          .insert(oauthGrants)
          .values({
            id: randomUUID(),
            userId,
            clientId,
            scopes: scopes.join(" "),
            createdAt: t,
          })
          .returning()
          .get();
      });
    },

    /** Active connections of one user (or of everyone), newest first, with client names. */
    listGrants(
      filter: { userId?: string } = {},
    ): { grant: OAuthGrant; client: OAuthClient; user: User }[] {
      return db
        .select({ grant: oauthGrants, client: oauthClients, user: users })
        .from(oauthGrants)
        .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
        .innerJoin(users, eq(users.id, oauthGrants.userId))
        .where(
          and(
            isNull(oauthGrants.revokedAt),
            filter.userId ? eq(oauthGrants.userId, filter.userId) : undefined,
          ),
        )
        .orderBy(desc(oauthGrants.createdAt))
        .all();
    },

    getGrant(id: string): OAuthGrant | undefined {
      return db.select().from(oauthGrants).where(eq(oauthGrants.id, id)).get();
    },

    /** Revoke a connection and every token of it. `userId` restricts to the owner (self-service). */
    revokeGrant(id: string, userId?: string): OAuthGrant | undefined {
      return immediate(db, (tx) => {
        const g = tx
          .select()
          .from(oauthGrants)
          .where(
            and(
              eq(oauthGrants.id, id),
              isNull(oauthGrants.revokedAt),
              userId ? eq(oauthGrants.userId, userId) : undefined,
            ),
          )
          .get();
        if (!g) return undefined;
        revokeGrantRow(tx, id, now());
        return g;
      });
    },

    // --- codes -------------------------------------------------------------------------------

    issueCode(input: {
      grantId: string;
      redirectUri: string;
      codeChallenge: string;
      resource: string;
      scopes: OAuthScope[];
    }): string {
      const code = randomToken(32);
      db.insert(oauthCodes)
        .values({
          codeHash: hashToken(code),
          grantId: input.grantId,
          redirectUri: input.redirectUri,
          codeChallenge: input.codeChallenge,
          resource: input.resource,
          scopes: input.scopes.join(" "),
          expiresAt: now() + CODE_TTL_MS,
        })
        .run();
      return code;
    },

    // --- token endpoint ----------------------------------------------------------------------

    /** `authorization_code` grant. Throws OAuthError. */
    exchangeCode(input: {
      code: string;
      clientId: string;
      redirectUri: string;
      verifier: string;
      resource?: string;
    }): { tokens: TokenSet; grant: OAuthGrant; user: User } {
      const reuse: { grantId: string | null } = { grantId: null };
      // Junk codes are refused without taking the database's write lock.
      const exists = db
        .select({ h: oauthCodes.codeHash })
        .from(oauthCodes)
        .where(eq(oauthCodes.codeHash, hashToken(input.code)))
        .get();
      if (!exists) throw new OAuthError("invalid_grant", "unknown or expired authorization code");
      const result = immediate(db, (tx) => {
        const t = now();
        const row = tx
          .select()
          .from(oauthCodes)
          .where(eq(oauthCodes.codeHash, hashToken(input.code)))
          .get();
        if (!row) throw new OAuthError("invalid_grant", "unknown or expired authorization code");
        if (row.usedAt !== null) {
          // RFC 9700: a second use means the code leaked; revoke what it produced.
          revokeGrantRow(tx, row.grantId, t);
          reuse.grantId = row.grantId;
          return null;
        }
        if (row.expiresAt <= t) throw new OAuthError("invalid_grant", "authorization code expired");
        const gu = grantAndUser(tx, row.grantId);
        if (!gu || gu.grant.revokedAt !== null || gu.user.disabledAt !== null) {
          throw new OAuthError("invalid_grant", "the connection is no longer active");
        }
        if (gu.grant.clientId !== input.clientId) {
          throw new OAuthError("invalid_grant", "code was issued to a different client");
        }
        if (row.redirectUri !== input.redirectUri) {
          throw new OAuthError(
            "invalid_grant",
            "redirect_uri does not match the authorization request",
          );
        }
        if (input.resource !== undefined && input.resource !== row.resource) {
          throw new OAuthError(
            "invalid_target",
            "resource does not match the authorization request",
          );
        }
        if (!VERIFIER.test(input.verifier)) {
          throw new OAuthError("invalid_grant", "code_verifier is malformed");
        }
        if (!safeEqual(pkceChallenge(input.verifier), row.codeChallenge)) {
          throw new OAuthError("invalid_grant", "code_verifier does not match the code_challenge");
        }
        const claimed = tx
          .update(oauthCodes)
          .set({ usedAt: t })
          .where(and(eq(oauthCodes.codeHash, row.codeHash), isNull(oauthCodes.usedAt)))
          .run().changes;
        if (claimed !== 1) throw new OAuthError("invalid_grant", "authorization code already used");
        // The code carries what was approved; the grant may have been re-consented since.
        const grant: OAuthGrant = { ...gu.grant, scopes: row.scopes };
        const tokens = issuePair(tx, grant, gu.user);
        tx.update(oauthClients)
          .set({ lastUsedAt: t })
          .where(eq(oauthClients.id, input.clientId))
          .run();
        return { tokens, grant: gu.grant, user: gu.user };
      });
      if (result === null) {
        opts.onRefreshReuse?.();
        throw new OAuthReuseError("code", reuse.grantId as string);
      }
      return result;
    },

    /** `refresh_token` grant with rotation and reuse detection. Throws OAuthError. */
    refresh(input: { token: string; clientId: string }): {
      tokens: TokenSet;
      grant: OAuthGrant;
      user: User;
    } {
      let reuseOf: string | null = null;
      const exists = db
        .select({ h: oauthTokens.tokenHash })
        .from(oauthTokens)
        .where(
          and(eq(oauthTokens.tokenHash, hashToken(input.token)), eq(oauthTokens.kind, "refresh")),
        )
        .get();
      if (!exists) throw new OAuthError("invalid_grant", "unknown refresh token");
      const result = immediate(db, (tx) => {
        const t = now();
        const row = tx
          .select()
          .from(oauthTokens)
          .where(
            and(eq(oauthTokens.tokenHash, hashToken(input.token)), eq(oauthTokens.kind, "refresh")),
          )
          .get();
        if (!row) throw new OAuthError("invalid_grant", "unknown refresh token");
        const gu = grantAndUser(tx, row.grantId);
        if (!gu || gu.grant.revokedAt !== null) {
          throw new OAuthError("invalid_grant", "the connection was revoked");
        }
        if (gu.grant.clientId !== input.clientId) {
          throw new OAuthError("invalid_grant", "refresh token was issued to a different client");
        }
        if (row.revokedAt !== null) {
          // A rotated token came back: someone holds a stale copy. Kill the whole family.
          revokeFamily(tx, row.familyId, t);
          reuseOf = row.grantId;
          return null;
        }
        const familyEnd = row.familyExpiresAt ?? row.expiresAt;
        if (row.expiresAt <= t || familyEnd <= t) {
          throw new OAuthError("invalid_grant", "refresh token expired");
        }
        if (gu.user.disabledAt !== null) {
          throw new OAuthError("invalid_grant", "the connection is no longer active");
        }
        const claimed = tx
          .update(oauthTokens)
          .set({ revokedAt: t })
          .where(and(eq(oauthTokens.tokenHash, row.tokenHash), isNull(oauthTokens.revokedAt)))
          .run().changes;
        if (claimed !== 1) throw new OAuthError("invalid_grant", "refresh token already used");
        const tokens = issuePair(tx, gu.grant, gu.user, { id: row.familyId, expiresAt: familyEnd });
        tx.update(oauthClients)
          .set({ lastUsedAt: t })
          .where(eq(oauthClients.id, input.clientId))
          .run();
        return { tokens, grant: gu.grant, user: gu.user };
      });
      if (result === null) {
        opts.onRefreshReuse?.();
        throw new OAuthReuseError("refresh", reuseOf as unknown as string);
      }
      return result;
    },

    /** RFC 7009: revoking either kind of token ends its whole family. Never throws on unknown tokens. */
    revokeToken(token: string, clientId?: string): { grantId: string } | null {
      const exists = db
        .select({ h: oauthTokens.tokenHash })
        .from(oauthTokens)
        .where(eq(oauthTokens.tokenHash, hashToken(token)))
        .get();
      if (!exists) return null;
      return immediate(db, (tx) => {
        const row = tx
          .select()
          .from(oauthTokens)
          .where(eq(oauthTokens.tokenHash, hashToken(token)))
          .get();
        if (!row) return null;
        const g = tx.select().from(oauthGrants).where(eq(oauthGrants.id, row.grantId)).get();
        if (!g || (clientId !== undefined && g.clientId !== clientId)) return null;
        revokeFamily(tx, row.familyId, now());
        return { grantId: g.id };
      });
    },

    // --- resource side -----------------------------------------------------------------------

    /**
     * Resolve an MCP access token: live token, live grant, enabled user. Scopes are computed now,
     * so a demoted admin loses admin scopes at once and `SB_MCP_ADMIN=off` hides them everywhere.
     */
    authenticate(token: string): AuthenticatedGrant | null {
      if (!token) return null;
      const t = now();
      const row = db
        .select({ tok: oauthTokens, grant: oauthGrants, user: users, client: oauthClients })
        .from(oauthTokens)
        .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
        .innerJoin(users, eq(users.id, oauthGrants.userId))
        .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
        .where(and(eq(oauthTokens.tokenHash, hashToken(token)), eq(oauthTokens.kind, "access")))
        .get();
      if (!row) return null;
      if (row.tok.revokedAt !== null || row.tok.expiresAt <= t) return null;
      if (row.grant.revokedAt !== null || row.user.disabledAt !== null) return null;
      if (row.grant.lastUsedAt === null || t - row.grant.lastUsedAt >= LAST_USED_TOUCH_MS) {
        db.update(oauthGrants).set({ lastUsedAt: t }).where(eq(oauthGrants.id, row.grant.id)).run();
      }
      return {
        user: row.user,
        grant: row.grant,
        client: row.client,
        scopes: effectiveScopes(row.grant.scopes, row.user, adminEnabled()),
      };
    },
  };
}

export type OAuthService = ReturnType<typeof createOAuth>;
