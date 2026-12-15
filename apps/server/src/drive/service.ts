/**
 * Connections to Google Drive: the three modes, the OAuth state/PKCE flow, status, test, disconnect
 * and the folder preview (PHASE6-SPEC 6a.4, 6a.13). Errors are `HttpError`s with the spec's codes.
 * Nothing returned from here contains a secret, a Google URL, a file id or an account permission id.
 */
import { and, eq, inArray, lt, ne } from "drizzle-orm";
import { DecryptError, driveAad, hashToken, randomToken, type Secrets } from "../auth/crypto.js";
import type { DriveMode, DriveSettings } from "../config.js";
import type { Db } from "../db/client.js";
import {
  type DriveCredential,
  driveCredentials,
  driveOauthPending,
  driveOauthStates,
  libraries,
  libraryGrants,
  type User,
  users,
} from "../db/schema.js";
import type { GoogleClient } from "../google/client.js";
import { DriveApi, FOLDER_MIME } from "../google/drive.js";
import { GoogleError } from "../google/errors.js";
import { exchangeCode, newPkce, revokeToken, serviceAccountToken } from "../google/tokens.js";
import { HttpError, notFound } from "../http/errors.js";
import type { Logger } from "../lib/logger.js";
import {
  type CredentialsService,
  CredentialUnavailableError,
  scopeLevelFor,
  scopesFor,
} from "./credentials.js";
import { parseFolderRef } from "./folder.js";
import { parseLibraryConfig } from "./lib-config.js";
import type { DriveLibraries } from "./libraries.js";
import type { DriveRuntime } from "./runtime.js";
import { ServiceAccountKeyError, validateServiceAccountKey } from "./service-account.js";

const STATE_TTL_MS = 10 * 60_000;
/** Lifetime of the one-time confirm code of an app-started flow (and of its pending grant). */
const CONFIRM_TTL_MS = 5 * 60_000;
const err = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  new HttpError(status, code, message, {}, extra);

/** Map a Google failure to the API's mapped codes. The Google body and reason text never leak. */
export function driveHttpError(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof CredentialUnavailableError) {
    return e.reason === "not_found"
      ? notFound("connection")
      : err(409, "drive_needs_reconnect", "Reconnect Google Drive.", {
          details: { reason: e.reason },
        });
  }
  if (!(e instanceof GoogleError)) return err(502, "drive_upstream_error", "Google Drive failed.");
  switch (e.kind) {
    case "grant_revoked":
      return err(409, "drive_needs_reconnect", "Reconnect Google Drive.", {
        details: {
          reason: e.reason === "secret_key_changed" ? "secret_key_changed" : "grant_revoked",
        },
      });
    case "client_invalid":
      return err(
        409,
        "drive_needs_reconnect",
        "The Google app was deleted or its secret changed.",
        {
          details: { reason: "client" },
        },
      );
    case "rate_limited":
    case "quota_day":
      return new HttpError(
        503,
        "drive_rate_limited",
        "Google Drive is rate limiting; try again later.",
        {
          "retry-after": String(
            Math.ceil((e.retryAfterMs ?? (e.kind === "quota_day" ? 1_800_000 : 5000)) / 1000),
          ),
        },
      );
    case "download_quota":
      return new HttpError(
        503,
        "drive_download_quota",
        "Google's download quota for this file is used up.",
        {
          "retry-after": "3600",
        },
      );
    case "not_found":
      return notFound("item");
    default:
      return err(502, "drive_upstream_error", "Google Drive failed.");
  }
}

export interface ConnectionView {
  id: string;
  mode: DriveMode;
  label: string;
  scopeLevel: string;
  status: string;
  statusDetail: string | null;
  lastErrorCode: string | null;
  accountEmail: string | null;
  saEmail: string | null;
  connectedAt: number | null;
  lastOkAt: number | null;
  /** `rootId` is the Drive folder id the library is rooted at (no secret; owner and admin only see it). */
  libraries: { id: string; name: string; rootId?: string }[];
  owner: { id: string; username: string };
}

export type WriteBlockedReason =
  | "read_only_scope"
  | "server_read_only"
  | "service_account_needs_shared_drive"
  | "folder_read_only";

/** Can SoundBucket write into this folder with this credential? (6a.4 quota rule, 6a.10). */
export function computeWritable(a: {
  mode: DriveMode;
  scopeLevel: string;
  serverReadOnly: boolean;
  driveId: string | null;
  canAddChildren: boolean;
}): { writable: boolean; writeBlockedReason: WriteBlockedReason | null } {
  const no = (r: WriteBlockedReason) => ({ writable: false, writeBlockedReason: r });
  if (a.serverReadOnly) return no("server_read_only");
  if (a.scopeLevel === "read") return no("read_only_scope");
  if (a.mode === "service_account" && a.driveId === null) {
    return no("service_account_needs_shared_drive");
  }
  if (!a.canAddChildren) return no("folder_read_only");
  return { writable: true, writeBlockedReason: null };
}

export interface DriveServiceDeps {
  db: Db;
  config: DriveSettings;
  secrets: Secrets;
  google: GoogleClient;
  credentials: CredentialsService;
  logger: Logger;
  now: () => number;
}

/** Where the OAuth callback sends the browser: the web page, or the native app's URL scheme. */
export type OAuthClient = "web" | "app";

/** `userId` and `client` come from the (verified) state, never from the request. */
export type CallbackResult = { userId: string; client: OAuthClient } & (
  | { connectionId: string; result: "ok"; reconnected: boolean; replacedAccount: boolean }
  | { connectionId: string; result: "denied" | "error"; reason: string; reconnected: false }
  /** `client: "app"` only: the grant waits for `confirm` with this one-time code (sent to the app). */
  | { connectionId: string; result: "pending"; confirmCode: string; reconnected: false }
);

/** A grant checked at the callback, kept sealed until it is committed. */
interface CheckedGrant {
  refreshToken: string;
  accountEmail: string | null;
  accountId: string | null;
  grantedScopes: string[];
  replaceAccount: boolean;
}

export type ConfirmResult =
  | { result: "ok"; reconnected: boolean; replacedAccount: boolean; connection: ConnectionView }
  | { result: "error"; reason: string; connection: ConnectionView };

export interface CallbackCaller {
  /** The session that sent the request, if any (cookie or bearer). */
  sessionUserId: string | null;
  /** Session-level checks for the state's owner (e.g. a TOTP policy the user does not meet yet). */
  userAllowed: (u: User) => boolean;
}

export function createDriveService(d: DriveServiceDeps) {
  const { db, config, secrets, google, credentials } = d;
  const api = new DriveApi(google);

  const availableModes = (): DriveMode[] =>
    config.modes.filter((m) => m !== "server" || Boolean(config.clientId && config.clientSecret));

  const canConnect = (u: Pick<User, "isAdmin" | "canUseDrive">): boolean =>
    config.enabled && (u.isAdmin || u.canUseDrive);

  const limitFor = (u: Pick<User, "isAdmin" | "maxDriveLibraries">): number | null =>
    u.isAdmin ? null : (u.maxDriveLibraries ?? config.maxLibrariesPerUser);

  function assertCanConnect(u: Pick<User, "isAdmin" | "canUseDrive">): void {
    if (!config.enabled)
      throw err(409, "drive_disabled", "Google Drive is turned off on this server.");
    if (!canConnect(u)) {
      throw err(
        403,
        "drive_not_allowed",
        "An administrator has not enabled Google Drive for your account.",
      );
    }
  }

  /** The caller's own credential, or 404 (a user can never name another user's id). */
  function ownedBy(userId: string, id: string): DriveCredential {
    const row = credentials.get(id);
    if (!row || row.userId !== userId) throw notFound("connection");
    return row;
  }

  function view(row: DriveCredential, owners?: Map<string, string>): ConnectionView {
    const username =
      owners?.get(row.userId) ??
      db.select({ u: users.username }).from(users).where(eq(users.id, row.userId)).get()?.u ??
      "";
    const libs = db
      .select({
        id: libraries.id,
        name: libraries.name,
        storageConfigJson: libraries.storageConfigJson,
      })
      .from(libraries)
      .where(eq(libraries.credentialId, row.id))
      .all()
      .map((l) => {
        let rootId: string | undefined;
        try {
          rootId = parseLibraryConfig(l.storageConfigJson).rootId;
        } catch {
          rootId = undefined;
        }
        return rootId ? { id: l.id, name: l.name, rootId } : { id: l.id, name: l.name };
      });
    return {
      id: row.id,
      mode: row.mode,
      label: row.label,
      scopeLevel: row.scopeLevel,
      status: row.status,
      statusDetail: row.statusDetail,
      lastErrorCode: row.lastErrorCode,
      accountEmail: row.accountEmail,
      saEmail: row.saEmail,
      connectedAt: row.connectedAt,
      lastOkAt: row.lastOkAt,
      libraries: libs,
      owner: { id: row.userId, username },
    };
  }

  const accountReplaced: ((credentialId: string) => void)[] = [];

  /**
   * Store a checked grant on the credential (the one place a refresh token from OAuth is kept).
   * Null when it is for a different Google account than the stored one and replacing was not asked.
   */
  async function commit(
    row: DriveCredential,
    g: CheckedGrant,
    bearer?: string,
  ): Promise<{ reconnected: boolean; replacedAccount: boolean } | null> {
    const changedAccount = row.accountId !== null && g.accountId !== row.accountId;
    if (changedAccount && !g.replaceAccount) return null;
    const reconnected = row.connectedAt !== null;
    credentials.connect(row, {
      refreshToken: g.refreshToken,
      accountEmail: g.accountEmail,
      accountId: g.accountId,
      grantedScopes: g.grantedScopes,
    });
    if (changedAccount) for (const cb of accountReplaced) cb(row.id);
    if (row.mode === "server" && row.scopeLevel === "file" && !config.readOnly) {
      // The app-created "SoundBucket" folder (6a.5); reused, never duplicated. A failure here is
      // retried when a library is bound to it, so it does not fail the connection.
      try {
        await api.ensureAppRoot({ credentialId: row.id, ...(bearer ? { bearer } : {}) });
      } catch (e) {
        d.logger.warn(
          { kind: e instanceof GoogleError ? e.kind : "error" },
          "could not create the SoundBucket folder at connect; will retry when a library is created",
        );
      }
    }
    return { reconnected, replacedAccount: changedAccount };
  }

  /**
   * Drop a pending grant that was never confirmed (its row is already deleted). A first connect's
   * grant is revoked at Google (best effort) unless the credential got connected meanwhile or a
   * newer attempt is pending: Google revokes per client and account, which would kill those too.
   */
  async function discardGrant(p: typeof driveOauthPending.$inferSelect): Promise<void> {
    try {
      const row = credentials.get(p.credentialId);
      if (!row || row.connectedAt !== null) return;
      const newer = db
        .select({ h: driveOauthPending.confirmHash })
        .from(driveOauthPending)
        .where(
          and(
            eq(driveOauthPending.credentialId, p.credentialId),
            ne(driveOauthPending.confirmHash, p.confirmHash),
          ),
        )
        .get();
      if (newer) return;
      const g = JSON.parse(
        secrets.openCredential(p.grantEnc, driveAad(p.credentialId, p.userId, "pending")),
      ) as CheckedGrant;
      await revokeToken(google, g.refreshToken);
    } catch {
      // best effort: the grant is unusable here either way
    }
  }

  /** Expired pending grants: deleted at once, then (first connects) revoked. */
  async function sweepPending(): Promise<number> {
    const expired = db
      .delete(driveOauthPending)
      .where(lt(driveOauthPending.expiresAt, d.now()))
      .returning()
      .all();
    for (const p of expired) await discardGrant(p);
    return expired.length;
  }

  /** Who would lose access if this connection ended (for the confirm step and the response). */
  function impact(credentialId: string): {
    libraries: { id: string; name: string }[];
    grantees: { username: string }[];
  } {
    const libs = db
      .select({ id: libraries.id, name: libraries.name, owner: libraries.ownerUserId })
      .from(libraries)
      .where(eq(libraries.credentialId, credentialId))
      .all();
    if (libs.length === 0) return { libraries: [], grantees: [] };
    const rows = db
      .select({ username: users.username, userId: users.id })
      .from(libraryGrants)
      .innerJoin(users, eq(users.id, libraryGrants.userId))
      .where(
        inArray(
          libraryGrants.libraryId,
          libs.map((l) => l.id),
        ),
      )
      .all()
      .filter((g) => !libs.some((l) => l.owner === g.userId));
    const names = [...new Set(rows.map((g) => g.username))];
    return {
      libraries: libs.map((l) => ({ id: l.id, name: l.name })),
      grantees: names.map((username) => ({ username })),
    };
  }

  const CLIENT_ID = /^[A-Za-z0-9._-]{8,200}\.apps\.googleusercontent\.com$/;
  const CLIENT_SECRET = /^[^\s]{8,200}$/;

  return {
    config,
    api,
    canConnect,
    limitFor,
    availableModes,
    view,

    /** Later batches discard a library's cached tree when its Google account was replaced. */
    onAccountReplaced(cb: (credentialId: string) => void): void {
      accountReplaced.push(cb);
    },

    status(u: User) {
      const connect = canConnect(u);
      const modes = connect ? availableModes() : [];
      return {
        enabled: config.enabled,
        canConnect: connect,
        modes,
        serverApp: modes.includes("server")
          ? { available: true, scopeLevel: scopeLevelFor("server", config.appScope) }
          : null,
        redirectUri: config.redirectUri ?? null,
        maxLibraries: limitFor(u),
        ownedLibraries: credentials.ownedDriveLibraries(u.id),
        readOnly: config.readOnly,
        pickerAvailable: Boolean(config.pickerApiKey && config.pickerAppId),
        /** The folder browser endpoint exists (lets the PWA detect an older server). */
        browse: config.enabled,
      };
    },

    /** `GET /api/me` addition. */
    meView(u: User) {
      return {
        enabled: config.enabled,
        canConnect: canConnect(u),
        connections: credentials.listForUser(u.id).filter((c) => c.status !== "revoked").length,
      };
    },

    list(u: User): ConnectionView[] {
      const owners = new Map([[u.id, u.username]]);
      return credentials.listForUser(u.id).map((r) => view(r, owners));
    },

    /** Admin only (the route checks): every user's connections, one users query for the owners. */
    listAll(): ConnectionView[] {
      const owners = new Map(
        db
          .select({ id: users.id, u: users.username })
          .from(users)
          .all()
          .map((r) => [r.id, r.u]),
      );
      return db
        .select()
        .from(driveCredentials)
        .all()
        .map((r) => view(r, owners));
    },

    get(u: User, id: string): ConnectionView {
      return view(ownedBy(u.id, id));
    },

    async createConnection(
      u: User,
      input: {
        mode: DriveMode;
        label?: string;
        scopeLevel?: "read" | "write";
        clientId?: string;
        clientSecret?: string;
        serviceAccountKey?: unknown;
      },
    ): Promise<ConnectionView & { scopes: string[]; redirectUri: string | null }> {
      assertCanConnect(u);
      if (!availableModes().includes(input.mode)) {
        throw err(
          409,
          "drive_mode_unavailable",
          "That connection mode is not available on this server.",
        );
      }
      const label =
        (input.label ?? "").trim().slice(0, 60) ||
        (input.mode === "service_account" ? "Service account" : "Google Drive");
      // Symbolic scope names: what will be requested, without echoing a Google URL.
      const scopeName = (l: DriveCredential["scopeLevel"]) =>
        l === "file" ? "drive.file" : l === "write" ? "drive" : "drive.readonly";
      const done = (row: DriveCredential) => ({
        ...view(row),
        scopes: [scopeName(row.scopeLevel)],
        redirectUri: config.redirectUri ?? null,
      });

      if (input.mode === "server") {
        if (input.clientId || input.clientSecret || input.serviceAccountKey) {
          throw err(400, "invalid_request", "The server app takes no client or key fields.");
        }
        return done(
          credentials.insert({
            userId: u.id,
            mode: "server",
            label,
            scopeLevel: scopeLevelFor("server", config.appScope),
          }),
        );
      }

      const scopeLevel = input.scopeLevel ?? "read";
      if (input.mode === "byo") {
        const clientId = (input.clientId ?? "").trim();
        const clientSecret = (input.clientSecret ?? "").trim();
        if (!CLIENT_ID.test(clientId) || !CLIENT_SECRET.test(clientSecret)) {
          throw err(
            400,
            "invalid_client",
            "That does not look like a Google OAuth client id and secret.",
          );
        }
        return done(
          credentials.insert({
            userId: u.id,
            mode: "byo",
            label,
            scopeLevel,
            client: { clientId, clientSecret },
          }),
        );
      }

      // Service account.
      let key: ReturnType<typeof validateServiceAccountKey>;
      try {
        key = validateServiceAccountKey(input.serviceAccountKey);
      } catch (e) {
        if (e instanceof ServiceAccountKeyError) {
          throw err(
            400,
            "invalid_service_account_key",
            "That is not a usable service-account key.",
            {
              details: { reason: e.problem },
            },
          );
        }
        throw e;
      }
      const row = credentials.insert({
        userId: u.id,
        mode: "service_account",
        label,
        scopeLevel,
        serviceAccount: key,
        saEmail: key.client_email,
      });
      try {
        // Prove the key works before it is kept.
        await serviceAccountToken(google, {
          email: key.client_email,
          privateKey: key.private_key,
          scopes: scopesFor(scopeLevel),
          now: d.now(),
        });
      } catch (e) {
        db.delete(driveCredentials).where(eq(driveCredentials.id, row.id)).run();
        if (
          e instanceof GoogleError &&
          (e.kind === "grant_revoked" || e.kind === "client_invalid")
        ) {
          throw err(
            400,
            "invalid_service_account_key",
            "Google rejected that service-account key.",
            {
              details: { reason: "key_rejected" },
            },
          );
        }
        throw driveHttpError(e);
      }
      credentials.connect(row, {
        accountEmail: null,
        accountId: null,
        grantedScopes: scopesFor(scopeLevel),
      });
      return done(credentials.get(row.id) as DriveCredential);
    },

    /** Step 2 of the OAuth flow (modes A and C): the URL for the user's browser. */
    authorize(
      u: User,
      id: string,
      opts: { replaceAccount?: boolean; client?: OAuthClient } = {},
    ): { authUrl: string } {
      assertCanConnect(u);
      const row = ownedBy(u.id, id);
      if (row.mode === "service_account") {
        throw err(400, "invalid_request", "A service account does not use OAuth.");
      }
      if (row.status === "revoked" && row.mode === "byo") {
        throw err(409, "drive_revoked", "This connection was disconnected; create a new one.");
      }
      let oauth: ReturnType<CredentialsService["openOAuthClient"]>;
      try {
        oauth = credentials.openOAuthClient(row);
      } catch (e) {
        if (e instanceof DecryptError) {
          credentials.markNeedsReconnect(row.id, "secret_key_changed");
          throw err(409, "drive_needs_reconnect", "Reconnect Google Drive.", {
            details: { reason: "secret_key_changed" },
          });
        }
        throw driveHttpError(e);
      }
      const state = randomToken(32);
      const pkce = newPkce();
      const t = d.now();
      // One pending authorisation per credential: a new attempt replaces the old state.
      db.delete(driveOauthStates).where(eq(driveOauthStates.credentialId, row.id)).run();
      db.insert(driveOauthStates)
        .values({
          stateHash: hashToken(state),
          userId: u.id,
          credentialId: row.id,
          verifierEnc: secrets.sealCredential(
            JSON.stringify({
              verifier: pkce.verifier,
              replaceAccount: opts.replaceAccount === true,
            }),
            driveAad(row.id, u.id, "verifier"),
          ),
          client: opts.client === "app" ? "app" : "web",
          expiresAt: t + STATE_TTL_MS,
          createdAt: t,
        })
        .run();
      const q = new URLSearchParams({
        client_id: oauth.clientId,
        redirect_uri: config.redirectUri ?? "",
        response_type: "code",
        scope: scopesFor(row.scopeLevel).join(" "),
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "false",
        state,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
      });
      return { authUrl: `${google.endpoints.authUrl}?${q.toString()}` };
    },

    /**
     * Step 3: the browser is back from Google. The state alone identifies the user: it is random
     * (256 bits), stored hashed, single use, bound to one user and credential, and expires after
     * 10 minutes; the code is redeemed with its PKCE verifier. A `web` state also needs the owner's
     * session (the browser that started it), as before; an `app` state is finished in a browser
     * tab without the app's session, so its grant is only parked (`result: "pending"`) until the
     * owner's session confirms it (`confirm`). A session of another user is refused either way.
     * A bad, expired, replayed or foreign state throws `oauth_state_invalid` (and the row is gone);
     * every other outcome is a result for the redirect.
     */
    async callback(
      caller: CallbackCaller,
      q: { code?: string; state?: string; error?: string },
    ): Promise<CallbackResult> {
      const invalid = () =>
        err(400, "oauth_state_invalid", "This sign-in link is invalid or has expired.");
      if (!q.state || q.state.length > 200) throw invalid();
      const hash = hashToken(q.state);
      // Single use: the row is taken and deleted in one statement, whatever happens next.
      const st = db
        .delete(driveOauthStates)
        .where(eq(driveOauthStates.stateHash, hash))
        .returning()
        .get();
      if (!st) throw invalid();
      if (st.expiresAt <= d.now()) throw invalid();
      if (caller.sessionUserId !== null && caller.sessionUserId !== st.userId) throw invalid();
      const client: OAuthClient = st.client === "app" ? "app" : "web";
      if (client === "web" && caller.sessionUserId === null) throw invalid();
      const u = db.select().from(users).where(eq(users.id, st.userId)).get();
      if (!u || u.disabledAt !== null || !caller.userAllowed(u)) throw invalid();
      const row = credentials.get(st.credentialId);
      if (!row || row.userId !== u.id) throw invalid();
      const base = { userId: u.id, client };
      if (!canConnect(u)) {
        // The toggle was switched off after the flow started: nothing is stored.
        return {
          ...base,
          connectionId: row.id,
          result: "error",
          reason: "drive_not_allowed",
          reconnected: false,
        };
      }
      const fail = (result: "denied" | "error", reason: string): CallbackResult => {
        if (result === "error") credentials.noteError(row.id, reason);
        return { ...base, connectionId: row.id, result, reason, reconnected: false };
      };
      if (q.error) return fail(q.error === "access_denied" ? "denied" : "error", "oauth_denied");
      if (!q.code || q.code.length > 2048) return fail("error", "bad_callback");

      let verifier: string;
      let replaceAccount: boolean;
      let oauth: ReturnType<CredentialsService["openOAuthClient"]>;
      try {
        const v = JSON.parse(
          secrets.openCredential(st.verifierEnc, driveAad(row.id, u.id, "verifier")),
        ) as { verifier: string; replaceAccount: boolean };
        verifier = v.verifier;
        replaceAccount = v.replaceAccount === true;
        oauth = credentials.openOAuthClient(row);
      } catch (e) {
        if (e instanceof DecryptError) {
          credentials.markNeedsReconnect(row.id, "secret_key_changed");
          return fail("error", "secret_key_changed");
        }
        return fail("error", "client_unavailable");
      }

      let grant: Awaited<ReturnType<typeof exchangeCode>>;
      try {
        grant = await exchangeCode(google, {
          oauth,
          code: q.code,
          verifier,
          redirectUri: config.redirectUri ?? "",
          now: d.now(),
        });
      } catch (e) {
        const kind = e instanceof GoogleError ? e.kind : "transient";
        return fail(
          "error",
          kind === "client_invalid"
            ? "client_invalid"
            : kind === "transient"
              ? "upstream"
              : "exchange_failed",
        );
      }
      // Google revokes per client and user grant, so revoking a reconnect's new token would also kill
      // the refresh token already stored. Only a first connect (nothing stored yet) revokes; a
      // reconnect just discards the new tokens.
      const firstConnect = row.connectedAt === null;
      const revokeNew = async () => {
        if (!firstConnect) return;
        await revokeToken(google, grant.refreshToken ?? grant.accessToken);
      };
      if (!grant.refreshToken) {
        await revokeNew();
        return fail("error", "no_refresh_token");
      }
      const wanted = scopesFor(row.scopeLevel);
      if (!wanted.every((s) => grant.scopes.includes(s))) {
        await revokeNew();
        return fail("error", "scope_insufficient");
      }
      let about: Awaited<ReturnType<DriveApi["about"]>>;
      try {
        about = await api.about({ credentialId: row.id, bearer: grant.accessToken });
      } catch {
        await revokeNew();
        return fail("error", "upstream");
      }
      const accountId = about.user.permissionId ?? null;
      const changedAccount = row.accountId !== null && accountId !== row.accountId;
      if (changedAccount && !replaceAccount) {
        await revokeNew();
        return fail("error", "account_mismatch");
      }
      const checked: CheckedGrant = {
        refreshToken: grant.refreshToken,
        accountEmail: about.user.emailAddress ?? null,
        accountId,
        grantedScopes: grant.scopes,
        replaceAccount,
      };
      if (client === "app") {
        // Not committed: whoever finishes the flow in a browser is not proven to be the owner. The
        // grant waits, sealed, for the owner's session to present the code the app received.
        const confirmCode = randomToken(32);
        const t = d.now();
        // One pending grant per credential (a newer attempt replaces it; not revoked, because Google
        // revokes per client and account, which would also kill the newer grant).
        db.delete(driveOauthPending).where(eq(driveOauthPending.credentialId, row.id)).run();
        db.insert(driveOauthPending)
          .values({
            confirmHash: hashToken(confirmCode),
            userId: u.id,
            credentialId: row.id,
            grantEnc: secrets.sealCredential(
              JSON.stringify(checked),
              driveAad(row.id, u.id, "pending"),
            ),
            expiresAt: t + CONFIRM_TTL_MS,
            createdAt: t,
          })
          .run();
        return {
          ...base,
          connectionId: row.id,
          result: "pending",
          confirmCode,
          reconnected: false,
        };
      }
      const done = await commit(row, checked, grant.accessToken);
      if (!done) return fail("error", "account_mismatch");
      return { ...base, connectionId: row.id, result: "ok", ...done };
    },

    /**
     * Step 4 of an app-started flow: the owner's session presents the one-time code the app got in
     * the redirect. The code is single use (taken and deleted in one statement), expires after 5
     * minutes and is bound to the owner and the connection; anything else is `oauth_confirm_invalid`
     * and the pending grant is discarded. Then the grant is committed exactly like a web callback.
     */
    async confirm(u: User, id: string, code: string): Promise<ConfirmResult> {
      const invalid = () =>
        err(400, "oauth_confirm_invalid", "This confirmation is invalid or has expired.");
      if (!code || code.length > 200) throw invalid();
      const p = db
        .delete(driveOauthPending)
        .where(eq(driveOauthPending.confirmHash, hashToken(code)))
        .returning()
        .get();
      if (!p) throw invalid();
      if (p.expiresAt <= d.now() || p.userId !== u.id || p.credentialId !== id) {
        await discardGrant(p);
        throw invalid();
      }
      const row = credentials.get(p.credentialId);
      if (!row || row.userId !== u.id) throw invalid();
      if (!canConnect(u) || (row.status === "revoked" && row.mode === "byo")) {
        await discardGrant(p);
        assertCanConnect(u);
        throw err(409, "drive_revoked", "This connection was disconnected; create a new one.");
      }
      let g: CheckedGrant;
      try {
        g = JSON.parse(
          secrets.openCredential(p.grantEnc, driveAad(row.id, u.id, "pending")),
        ) as CheckedGrant;
      } catch {
        credentials.noteError(row.id, "secret_key_changed");
        return {
          result: "error",
          reason: "secret_key_changed",
          connection: view(credentials.get(row.id) as DriveCredential),
        };
      }
      const done = await commit(row, g);
      if (!done) {
        credentials.noteError(row.id, "account_mismatch");
        return {
          result: "error",
          reason: "account_mismatch",
          connection: view(credentials.get(row.id) as DriveCredential),
        };
      }
      return {
        result: "ok",
        ...done,
        connection: view(credentials.get(row.id) as DriveCredential),
      };
    },

    /** One `about.get`; updates the stored status. */
    async test(u: User, id: string): Promise<ConnectionView> {
      assertCanConnect(u);
      const row = ownedBy(u.id, id);
      if (row.status !== "connected") {
        throw err(409, "drive_needs_reconnect", "Reconnect Google Drive.", {
          details: { reason: row.statusDetail ?? row.status },
        });
      }
      try {
        await api.about({ credentialId: row.id });
      } catch (e) {
        credentials.noteError(row.id, e instanceof GoogleError ? e.kind : "error");
        throw driveHttpError(e);
      }
      credentials.setStatus(row.id, "connected", null);
      return view(credentials.get(row.id) as DriveCredential);
    },

    impact,

    /** Rename: owner or admin, any status, Drive on or off. Only the label changes. */
    rename(actor: User, id: string, label: string) {
      const row = credentials.get(id);
      if (!row || (row.userId !== actor.id && !actor.isAdmin)) throw notFound("connection");
      db.update(driveCredentials)
        .set({ label, updatedAt: d.now() })
        .where(eq(driveCredentials.id, id))
        .run();
      return {
        byAdmin: row.userId !== actor.id,
        ownerUserId: row.userId,
        connection: view(credentials.get(id) as DriveCredential),
      };
    },

    /**
     * Disconnect: revoke at Google (best effort), then overwrite and null the secrets, drop tokens and
     * caches and mark `revoked`. Libraries are kept (unplayable, "Disconnected"). Owner or admin.
     */
    async disconnect(actor: User, id: string) {
      const row = credentials.get(id);
      if (!row || (row.userId !== actor.id && !actor.isAdmin)) throw notFound("connection");
      const affected = impact(id);
      let revoked = false;
      if (row.mode !== "service_account" && row.status !== "revoked") {
        try {
          const m = credentials.openMaterial(row);
          if (m.kind === "oauth") revoked = await revokeToken(google, m.refreshToken);
        } catch {
          // Undecryptable or already gone: nothing to revoke; the wipe below still happens.
        }
      }
      // Libraries keep the revoked row so they show "Disconnected"; an unused connection goes entirely.
      if (affected.libraries.length === 0) credentials.remove(id);
      else credentials.wipe(id);
      return {
        revoked,
        byAdmin: row.userId !== actor.id,
        ownerUserId: row.userId,
        affectedLibraries: affected.libraries,
        affectedGrantees: affected.grantees,
      };
    },

    /** Wizard preview: what a folder is, without creating anything. */
    async checkFolder(u: User, input: { connectionId: string; folder: string }) {
      const r = await this.inspectFolder(u, input);
      return {
        name: r.name,
        driveType: r.driveType,
        writable: r.writable,
        writeBlockedReason: r.writeBlockedReason,
        // Preserved episodes are saved into the folder, so a podcast library needs write access.
        podcastAllowed: r.writable,
      };
    },

    /**
     * Folder browser: the sub-folders of `parent` (`root`, `shared` for Shared drives, or a folder id the
     * caller already validated with `parseBrowseParent`). Owner only; folder names are user data and are
     * returned but never logged.
     */
    async browseFolders(
      u: User,
      id: string,
      input: { parent: string; pageToken?: string },
    ): Promise<BrowseResult> {
      assertCanConnect(u);
      const row = ownedBy(u.id, id);
      if (row.status !== "connected") {
        throw err(409, "drive_needs_reconnect", "Reconnect Google Drive.", {
          details: { reason: row.statusDetail ?? row.status },
        });
      }
      if (row.mode === "server" && row.scopeLevel === "file") {
        throw err(
          409,
          "drive_browse_unavailable",
          "This connection can only use the SoundBucket folder, so folders cannot be browsed.",
        );
      }
      const parent = parseBrowseParent(input.parent);
      if (!parent) throw err(400, "drive_folder_invalid", "That is not a Drive folder id.");
      const auth = { credentialId: row.id };
      const isSa = row.mode === "service_account";
      const notVisible = () =>
        err(
          400,
          "drive_folder_invalid",
          "That folder was not found, or this connection cannot see it.",
        );
      const sortName = (a: BrowseEntry, b: BrowseEntry) =>
        a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name);
      try {
        if (parent === "shared") {
          try {
            const r = await api.listDrives(auth, { pageToken: input.pageToken });
            const entries: BrowseEntry[] = r.drives
              .map((x) => ({ id: x.id, name: x.name ?? "", kind: "shared_drive" as const }))
              .sort(sortName);
            return {
              parent: null,
              entries,
              nextPageToken: r.nextPageToken ?? null,
              sharedDrivesAvailable: true,
            };
          } catch (e) {
            if (isSa && e instanceof GoogleError && e.kind === "not_found") {
              return {
                parent: null,
                entries: [],
                nextPageToken: null,
                sharedDrivesAvailable: false,
              };
            }
            throw e;
          }
        }
        let parentInfo: BrowseResult["parent"];
        let q: string;
        let driveId: string | undefined;
        let sharedDrivesAvailable = true;
        if (parent === "root") {
          parentInfo = { id: "root", name: isSa ? "Shared with me" : "My Drive" };
          q = `${isSa ? "sharedWithMe" : "'root' in parents"} and mimeType = '${FOLDER_MIME}' and trashed = false`;
          if (isSa && !input.pageToken) {
            // A service account may not be allowed to list Shared drives at all; the UI hides the tab.
            try {
              await api.listDrives(auth);
            } catch (e) {
              if (e instanceof GoogleError && e.kind === "not_found") sharedDrivesAvailable = false;
              else throw e;
            }
          }
        } else {
          let f: Awaited<ReturnType<DriveApi["getFile"]>>;
          try {
            f = await api.getFile(auth, parent, "id,name,mimeType,trashed,driveId");
          } catch (e) {
            if (e instanceof GoogleError && (e.kind === "not_found" || e.kind === "unplayable")) {
              throw notVisible();
            }
            throw e;
          }
          if (f.mimeType !== FOLDER_MIME || f.trashed === true) throw notVisible();
          parentInfo = { id: parent, name: f.name ?? "" };
          // A folder in a Shared drive is listed in that drive's corpus (the `user` corpus omits it).
          driveId = f.driveId ?? undefined;
          // `parent` passed the id pattern, so it cannot break out of the quotes.
          q = `'${parent}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`;
        }
        let page: Awaited<ReturnType<DriveApi["listFiles"]>>;
        try {
          page = await api.listFiles(auth, {
            q,
            fields: "id,name,driveId",
            pageSize: 200,
            pageToken: input.pageToken,
            driveId,
            orderBy: "folder,name_natural",
          });
        } catch (e) {
          if (e instanceof GoogleError && e.kind === "not_found") throw notVisible();
          throw e;
        }
        return {
          parent: parentInfo,
          entries: page.files.map((x) => ({
            id: x.id,
            name: x.name ?? "",
            kind: "folder" as const,
          })),
          nextPageToken: page.nextPageToken ?? null,
          sharedDrivesAvailable,
        };
      } catch (e) {
        if (e instanceof GoogleError) credentials.noteError(row.id, e.kind);
        throw driveHttpError(e);
      }
    },

    /**
     * Validate a Drive folder for a library (6a.5): a readable, untrashed folder that is not the My
     * Drive root. For mode C with `drive.file` the app's own "SoundBucket" folder is found or created
     * and `folder` is ignored. The returned id is for the library row only, never for a response.
     */
    async inspectFolder(u: User, input: { connectionId: string; folder?: string }) {
      assertCanConnect(u);
      const row = ownedBy(u.id, input.connectionId);
      if (row.status !== "connected") {
        throw err(409, "drive_needs_reconnect", "Reconnect Google Drive.", {
          details: { reason: row.statusDetail ?? row.status },
        });
      }
      const notAllowed = () =>
        err(
          400,
          "drive_folder_not_allowed",
          "Choose a folder just for your audio, not your whole Drive.",
        );
      const auth = { credentialId: row.id };
      let folderId: string;
      if (row.mode === "server" && row.scopeLevel === "file" && !input.folder?.trim()) {
        // No folder named: the app's own "SoundBucket" folder, found or created, never duplicated. A
        // read-only server finds it but does not create it.
        try {
          folderId = (await api.ensureAppRoot(auth, { create: !config.readOnly })).id;
        } catch (e) {
          if (e instanceof GoogleError && e.reason === "app_root_missing") {
            throw err(
              409,
              "server_read_only",
              "This server is read-only; the folder cannot be created.",
            );
          }
          throw driveHttpError(e);
        }
      } else {
        if (!input.folder?.trim()) throw err(400, "drive_folder_invalid", "Choose a folder.");
        const ref = parseFolderRef(input.folder);
        if (ref.kind === "invalid")
          throw err(400, "drive_folder_invalid", "That is not a Drive folder link or id.");
        if (ref.kind === "root") throw notAllowed();
        folderId = ref.id;
      }
      let f: Awaited<ReturnType<DriveApi["getFile"]>>;
      try {
        f = await api.getFile(
          auth,
          folderId,
          "id,name,mimeType,trashed,driveId,appProperties,capabilities(canAddChildren,canEdit)",
        );
      } catch (e) {
        if (e instanceof GoogleError && (e.kind === "not_found" || e.kind === "unplayable")) {
          throw err(
            400,
            "drive_folder_invalid",
            "That folder was not found, or this connection cannot see it.",
          );
        }
        throw driveHttpError(e);
      }
      if (f.mimeType !== FOLDER_MIME || f.trashed === true) {
        throw err(400, "drive_folder_invalid", "That is not a folder, or it is in the trash.");
      }
      if (row.mode === "server" && row.scopeLevel === "file" && f.appProperties?.sb_root !== "1") {
        // With `drive.file` the library folder must be the one SoundBucket created (6a.5), not any
        // folder the app happens to be able to see.
        throw err(
          400,
          "drive_folder_invalid",
          "With this connection the library folder must be the SoundBucket folder the app created.",
        );
      }
      if (!f.driveId && row.mode !== "service_account") {
        try {
          const root = await api.getFile(auth, "root", "id");
          if (root.id === f.id) throw notAllowed();
        } catch (e) {
          if (e instanceof HttpError) throw e;
          // The root lookup is a safety net; a failure is not a reason to refuse the folder.
        }
      }
      const w = computeWritable({
        mode: row.mode,
        scopeLevel: row.scopeLevel,
        serverReadOnly: config.readOnly,
        driveId: f.driveId ?? null,
        canAddChildren: f.capabilities?.canAddChildren === true,
      });
      return {
        id: f.id,
        name: f.name ?? "",
        driveId: f.driveId ?? null,
        driveType: (f.driveId ? "shared" : "my") as "shared" | "my",
        credential: row,
        ...w,
      };
    },

    /** Hourly housekeeping (expired pending grants are deleted at once; revocation runs after). */
    janitor: () => {
      const r = credentials.janitor();
      sweepPending().catch((e: unknown) =>
        d.logger.warn(
          { err: e instanceof Error ? e.message : "error" },
          "pending grant sweep failed",
        ),
      );
      return r;
    },
    sweepPending,
  };
}

export interface BrowseEntry {
  id: string;
  name: string;
  kind: "folder" | "shared_drive";
}

export interface BrowseResult {
  parent: { id: string; name: string } | null;
  entries: BrowseEntry[];
  nextPageToken: string | null;
  sharedDrivesAvailable: boolean;
}

const BROWSE_ID = /^[A-Za-z0-9_-]{10,100}$/;

/** `root`, `shared` or a strict folder id; anything else is null (it must never reach a `q` string). */
export function parseBrowseParent(raw: string): "root" | "shared" | string | null {
  if (raw === "root" || raw === "shared") return raw;
  return BROWSE_ID.test(raw) ? raw : null;
}

export type DriveService = ReturnType<typeof createDriveService> & {
  credentials: CredentialsService;
  google: GoogleClient;
  /** Playback, node cache and probe proxy; set by `attachDriveRuntime` once the app has a data dir. */
  runtime: DriveRuntime | null;
  libraries: DriveLibraries | null;
  /** Resumable uploads into Drive; set together with the runtime. */
  uploads: import("./uploads.js").DriveUploads | null;
  /** Preserved podcast copies in Drive (DRIVE-PODCASTS-SPEC); set together with the uploads. */
  podcasts: import("./podcast-store.js").DrivePodcasts | null;
};
