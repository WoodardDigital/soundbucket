/**
 * Drive credentials at rest and in use (PHASE6-SPEC 6a.2, rules 3 and 4).
 *
 * Secrets are sealed with `Secrets.sealCredential` and an AAD that binds each value to its row, owner
 * and field. Decrypted material lives only inside `openMaterial`'s caller for the length of one call,
 * and access tokens only in a private in-memory map: other code reaches a token through
 * `withAccessToken(id, fn)`, never a getter. There is no method that returns a stored secret.
 */
import { randomUUID } from "node:crypto";
import { and, count, eq, lt } from "drizzle-orm";
import { DecryptError, driveAad, type Secrets } from "../auth/crypto.js";
import type { DriveMode, DriveSettings } from "../config.js";
import type { Db } from "../db/client.js";
import {
  type DriveCredential,
  type DriveCredentialStatus,
  type DriveScopeLevel,
  driveCredentials,
  driveOauthPending,
  driveOauthStates,
  libraries,
} from "../db/schema.js";
import type { GoogleClient } from "../google/client.js";
import { SCOPES } from "../google/endpoints.js";
import { GoogleError } from "../google/errors.js";
import type { DriveMetrics } from "../google/metrics.js";
import {
  type OAuthClient,
  refreshAccessToken,
  serviceAccountToken,
  type TokenGrant,
} from "../google/tokens.js";
import type { ServiceAccountKey } from "./service-account.js";

/** Never serialised, never logged. */
export type Material =
  | { kind: "oauth"; oauth: OAuthClient; refreshToken: string }
  | { kind: "sa"; key: ServiceAccountKey };

/** A credential is not usable for this caller (not found, not theirs, or sealed under another key). */
export class CredentialUnavailableError extends Error {
  constructor(readonly reason: "not_found" | "owner_mismatch" | "needs_reconnect") {
    super(`credential unavailable: ${reason}`);
    this.name = "CredentialUnavailableError";
  }
}

export const REFRESH_MARGIN_MS = 120_000;

export const scopeLevelFor = (
  mode: DriveMode,
  appScope: DriveSettings["appScope"],
): DriveScopeLevel =>
  mode === "server"
    ? appScope === "file"
      ? "file"
      : appScope === "readonly"
        ? "read"
        : "write"
    : "read";

/** The Google scope strings for a level (never taken from a request). */
export function scopesFor(level: DriveScopeLevel): string[] {
  return [level === "file" ? SCOPES.file : level === "write" ? SCOPES.full : SCOPES.readonly];
}

export interface CredentialsDeps {
  db: Db;
  secrets: Secrets;
  google: GoogleClient;
  config: DriveSettings;
  metrics?: DriveMetrics;
  now: () => number;
}

interface CachedToken {
  token: string;
  expiresAtMs: number;
}

export function createCredentials(d: CredentialsDeps) {
  const { db, secrets, google, config } = d;
  const tokens = new Map<string, CachedToken>();
  const inflight = new Map<string, Promise<string>>();
  const purgeHooks: ((credentialId: string) => void)[] = [];

  const get = (id: string): DriveCredential | undefined =>
    db.select().from(driveCredentials).where(eq(driveCredentials.id, id)).get();

  function setStatus(
    id: string,
    status: DriveCredentialStatus,
    detail: string | null,
    errorCode?: string,
  ): void {
    const t = d.now();
    db.update(driveCredentials)
      .set({
        status,
        statusDetail: detail,
        updatedAt: t,
        ...(errorCode ? { lastErrorAt: t, lastErrorCode: errorCode } : {}),
        ...(status === "connected" ? { lastOkAt: t } : {}),
      })
      .where(eq(driveCredentials.id, id))
      .run();
  }

  /** Decrypt a row's secrets. Throws `DecryptError` (wrong key, moved or edited row). */
  function openMaterial(row: DriveCredential): Material {
    if (row.mode === "service_account") {
      if (!row.clientEnc) throw new CredentialUnavailableError("needs_reconnect");
      const key = JSON.parse(
        secrets.openCredential(row.clientEnc, driveAad(row.id, row.userId, "sakey")),
      ) as ServiceAccountKey;
      return { kind: "sa", key };
    }
    if (!row.refreshEnc) throw new CredentialUnavailableError("needs_reconnect");
    const refreshToken = secrets.openCredential(
      row.refreshEnc,
      driveAad(row.id, row.userId, "refresh"),
    );
    let oauth: OAuthClient;
    if (row.mode === "server") {
      if (!config.clientId || !config.clientSecret)
        throw new CredentialUnavailableError("needs_reconnect");
      oauth = { clientId: config.clientId, clientSecret: config.clientSecret };
    } else {
      if (!row.clientEnc) throw new CredentialUnavailableError("needs_reconnect");
      const c = JSON.parse(
        secrets.openCredential(row.clientEnc, driveAad(row.id, row.userId, "client")),
      ) as { clientId: string; clientSecret: string };
      oauth = { clientId: c.clientId, clientSecret: c.clientSecret };
    }
    return { kind: "oauth", oauth, refreshToken };
  }

  /** The client (modes A and B) for a pending credential's code exchange; never persisted here. */
  function openOAuthClient(row: DriveCredential): OAuthClient {
    if (row.mode === "server") {
      if (!config.clientId || !config.clientSecret)
        throw new CredentialUnavailableError("needs_reconnect");
      return { clientId: config.clientId, clientSecret: config.clientSecret };
    }
    if (!row.clientEnc) throw new CredentialUnavailableError("needs_reconnect");
    const c = JSON.parse(
      secrets.openCredential(row.clientEnc, driveAad(row.id, row.userId, "client")),
    ) as { clientId: string; clientSecret: string };
    return { clientId: c.clientId, clientSecret: c.clientSecret };
  }

  const markNeedsReconnect = (id: string, detail: string): void => {
    tokens.delete(id);
    setStatus(id, "needs_reconnect", detail, detail);
  };

  async function mint(id: string): Promise<string> {
    const row = get(id);
    if (!row) throw new CredentialUnavailableError("not_found");
    if (row.status !== "connected") throw new GoogleError("grant_revoked", row.status);
    let material: Material;
    try {
      material = openMaterial(row);
    } catch (e) {
      if (e instanceof DecryptError) {
        markNeedsReconnect(id, "secret_key_changed");
        throw new GoogleError("grant_revoked", "secret_key_changed");
      }
      throw e;
    }
    let grant: TokenGrant;
    try {
      const now = d.now();
      grant =
        material.kind === "oauth"
          ? await refreshAccessToken(google, {
              oauth: material.oauth,
              refreshToken: material.refreshToken,
              now,
            })
          : await serviceAccountToken(google, {
              email: material.key.client_email,
              privateKey: material.key.private_key,
              scopes: scopesFor(row.scopeLevel),
              now,
            });
    } catch (e) {
      if (e instanceof GoogleError) {
        if (e.kind === "grant_revoked") {
          d.metrics?.tokenRefresh.inc({ outcome: "invalid_grant" });
          markNeedsReconnect(id, "grant_revoked");
        } else if (e.kind === "client_invalid") {
          d.metrics?.tokenRefresh.inc({ outcome: "client_invalid" });
          markNeedsReconnect(id, "client");
        } else {
          d.metrics?.tokenRefresh.inc({ outcome: "error" });
        }
      }
      throw e;
    }
    d.metrics?.tokenRefresh.inc({ outcome: "ok" });
    tokens.set(id, { token: grant.accessToken, expiresAtMs: grant.expiresAtMs });
    return grant.accessToken;
  }

  async function tokenFor(id: string, fresh: boolean): Promise<string> {
    const hit = tokens.get(id);
    if (!fresh && hit && hit.expiresAtMs - REFRESH_MARGIN_MS > d.now()) return hit.token;
    // Single flight: concurrent callers share one refresh.
    let p = inflight.get(id);
    if (!p) {
      p = mint(id).finally(() => inflight.delete(id));
      inflight.set(id, p);
    }
    return p;
  }

  return {
    get,

    listForUser(userId: string): DriveCredential[] {
      return db.select().from(driveCredentials).where(eq(driveCredentials.userId, userId)).all();
    },

    /** Rule 4: the credential of a library owner, or an error. Never a fallback to another credential. */
    forOwner(credentialId: string | null, ownerUserId: string | null): DriveCredential {
      if (!credentialId || !ownerUserId) throw new CredentialUnavailableError("not_found");
      const row = get(credentialId);
      if (!row) throw new CredentialUnavailableError("not_found");
      if (row.userId !== ownerUserId) throw new CredentialUnavailableError("owner_mismatch");
      return row;
    },

    insert(a: {
      userId: string;
      mode: DriveMode;
      label: string;
      scopeLevel: DriveScopeLevel;
      client?: { clientId: string; clientSecret: string };
      serviceAccount?: ServiceAccountKey;
      saEmail?: string;
    }): DriveCredential {
      const id = randomUUID();
      const t = d.now();
      const clientEnc = a.client
        ? secrets.sealCredential(JSON.stringify(a.client), driveAad(id, a.userId, "client"))
        : a.serviceAccount
          ? secrets.sealCredential(
              JSON.stringify({
                client_email: a.serviceAccount.client_email,
                private_key: a.serviceAccount.private_key,
              }),
              driveAad(id, a.userId, "sakey"),
            )
          : null;
      return db
        .insert(driveCredentials)
        .values({
          id,
          userId: a.userId,
          mode: a.mode,
          label: a.label,
          scopeLevel: a.scopeLevel,
          clientEnc,
          saEmail: a.saEmail ?? null,
          status: "pending",
          createdAt: t,
          updatedAt: t,
        })
        .returning()
        .get();
    },

    /** Store a refresh token (sealed) and mark connected. */
    connect(
      row: DriveCredential,
      a: {
        refreshToken?: string;
        accountEmail: string | null;
        accountId: string | null;
        grantedScopes: string[];
      },
    ): void {
      const t = d.now();
      db.update(driveCredentials)
        .set({
          ...(a.refreshToken
            ? {
                refreshEnc: secrets.sealCredential(
                  a.refreshToken,
                  driveAad(row.id, row.userId, "refresh"),
                ),
              }
            : {}),
          accountEmail: a.accountEmail,
          accountId: a.accountId,
          grantedScopes: a.grantedScopes.join(" "),
          status: "connected",
          statusDetail: null,
          connectedAt: row.connectedAt ?? t,
          lastOkAt: t,
          updatedAt: t,
        })
        .where(eq(driveCredentials.id, row.id))
        .run();
    },

    openOAuthClient,
    /** Decrypted material for revocation and token minting only. */
    openMaterial,
    setStatus,
    markNeedsReconnect,

    /** Record a failure that is not a state change of the grant itself (shown as lastErrorCode). */
    noteError(id: string, code: string): void {
      const t = d.now();
      db.update(driveCredentials)
        .set({ lastErrorAt: t, lastErrorCode: code, updatedAt: t })
        .where(eq(driveCredentials.id, id))
        .run();
    },

    /** The one way to use an access token: it is handed to `fn` and not returned. */
    async withAccessToken<T>(
      credentialId: string,
      fn: (accessToken: string) => Promise<T>,
      opts: { fresh?: boolean } = {},
    ): Promise<T> {
      return fn(await tokenFor(credentialId, opts.fresh === true));
    },

    dropToken(id: string): void {
      tokens.delete(id);
      inflight.delete(id);
      google.limiters.forget(id);
    },

    /** Later batches (block cache) register what to purge when a credential is wiped. */
    onWipe(cb: (credentialId: string) => void): void {
      purgeHooks.push(cb);
    },

    /**
     * Overwrite and null every secret column, drop in-memory tokens and run purge hooks. The row stays
     * (status `revoked`) so libraries keep a visible "Disconnected" state.
     */
    wipe(id: string): void {
      const t = d.now();
      // Overwrite first so the old ciphertext is not left in a freed page's live row version.
      db.update(driveCredentials)
        .set({ clientEnc: "wiped", refreshEnc: "wiped" })
        .where(eq(driveCredentials.id, id))
        .run();
      db.update(driveCredentials)
        .set({
          clientEnc: null,
          refreshEnc: null,
          status: "revoked",
          statusDetail: null,
          updatedAt: t,
        })
        .where(eq(driveCredentials.id, id))
        .run();
      db.delete(driveOauthStates).where(eq(driveOauthStates.credentialId, id)).run();
      db.delete(driveOauthPending).where(eq(driveOauthPending.credentialId, id)).run();
      tokens.delete(id);
      inflight.delete(id);
      google.limiters.forget(id);
      for (const cb of purgeHooks) cb(id);
    },

    /**
     * Wipe, then delete the row. For a connection no library uses: nothing needs its "Disconnected" state,
     * so keeping it would leave a card the owner can never clear.
     */
    remove(id: string): void {
      this.wipe(id);
      db.delete(driveCredentials).where(eq(driveCredentials.id, id)).run();
    },

    statusCounts(): { status: string; n: number }[] {
      return db
        .select({ status: driveCredentials.status, n: count() })
        .from(driveCredentials)
        .groupBy(driveCredentials.status)
        .all();
    },

    ownedDriveLibraries(userId: string): number {
      return (
        db
          .select({ n: count() })
          .from(libraries)
          .where(and(eq(libraries.ownerUserId, userId), eq(libraries.storageType, "gdrive")))
          .get()?.n ?? 0
      );
    },

    /** Hourly: expired OAuth states and credentials stuck in `pending` for a day. */
    janitor(): { states: number; credentials: number } {
      const t = d.now();
      const states = db
        .delete(driveOauthStates)
        .where(lt(driveOauthStates.expiresAt, t))
        .run().changes;
      const cred = db
        .delete(driveCredentials)
        .where(
          and(
            eq(driveCredentials.status, "pending"),
            lt(driveCredentials.createdAt, t - 86_400_000),
          ),
        )
        .run().changes;
      return { states, credentials: cred };
    },
  };
}

export type CredentialsService = ReturnType<typeof createCredentials>;
