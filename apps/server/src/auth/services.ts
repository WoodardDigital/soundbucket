import type { Config } from "../config.js";
import { type Db, immediate } from "../db/client.js";
import type { Metrics } from "../metrics.js";
import { type AuditService, createAudit } from "./audit.js";
import { type ChallengesService, createChallenges } from "./challenges.js";
import { type Clock, systemClock } from "./clock.js";
import { createSecrets, type Secrets } from "./crypto.js";
import { createHousekeeping, type Housekeeping } from "./housekeeping.js";
import { createInvites, type InvitesService } from "./invites.js";
import { legacyCookieCutover } from "./legacy-cookie.js";
import { createLibraries, type LibrariesService } from "./libraries.js";
import { createMfa, type MfaService } from "./mfa.js";
import { createOAuth, type OAuthService } from "./oauth.js";
import { createPasskeyCeremonies, type PasskeyCeremonies } from "./passkey-ceremonies.js";
import { createPasskeys, type PasskeysService } from "./passkeys.js";
import { type AuthRateLimiters, createAuthRateLimiters } from "./rate-limit.js";
import { createResets, type ResetsService } from "./resets.js";
import { createSessions, type SessionsService } from "./sessions.js";
import { createSetup, type SetupService } from "./setup.js";
import { createUsers, type UsersService } from "./users.js";

export interface AuthServices {
  secrets: Secrets;
  users: UsersService;
  sessions: SessionsService;
  challenges: ChallengesService;
  mfa: MfaService;
  invites: InvitesService;
  resets: ResetsService;
  libraries: LibrariesService;
  /** Phase 9a: OAuth grants and tokens for the MCP endpoint. */
  oauth: OAuthService;
  /** WebAuthn credentials (rows) and the in-memory ceremonies (challenges) of passkeys. */
  passkeys: PasskeysService;
  passkeyCeremonies: PasskeyCeremonies;
  audit: AuditService;
  setup: SetupService;
  housekeeping: Housekeeping;
  rateLimiters: AuthRateLimiters;
  /**
   * When this server first ran with the end date for the legacy `sb_session` cookie name (see
   * `legacyCookieAllowed`). Recorded once in `app_settings`.
   */
  legacyCookieCutoverAt: number;
  now: Clock;
  /**
   * Run several service calls as one IMMEDIATE transaction (their own transactions nest as
   * savepoints): a throw anywhere undoes all of them. Synchronous work only.
   */
  transaction<T>(fn: () => T): T;
}

export interface AuthServicesDeps {
  db: Db;
  config: Pick<Config, "secretKey" | "auth"> &
    Partial<Pick<Config, "backup" | "s3" | "uploads" | "mcp">>;
  /** Epoch-ms clock; injectable for tests. */
  now?: Clock;
  /** If given, `sb_sessions_active` is collected from the database. */
  metrics?: Pick<Metrics, "setSessionCounter">;
}

/** Wire every auth module over one database handle. */
export function createAuthServices({
  db,
  config,
  now = systemClock,
  metrics,
}: AuthServicesDeps): AuthServices {
  const secrets = createSecrets(config.secretKey);
  const audit = createAudit({ db, now });
  const sessions = createSessions({
    db,
    now,
    idleDays: config.auth.sessionIdleDays,
    maxDays: config.auth.sessionMaxDays,
  });
  metrics?.setSessionCounter(() => sessions.countActive());
  return {
    secrets,
    users: createUsers({ db, now }),
    sessions,
    challenges: createChallenges({ db, now }),
    mfa: createMfa({ db, now, secrets }),
    invites: createInvites({ db, now, defaultHours: config.auth.inviteDefaultHours }),
    resets: createResets({ db, now }),
    libraries: createLibraries({
      db,
      now,
      backupPrefix:
        config.backup?.target.kind === "s3" && config.backup.target.sameBucketAsMedia
          ? config.backup.target.prefix
          : undefined,
      rules: config.uploads
        ? {
            mediaBucket: config.s3?.bucket ?? "",
            stagingPrefix: config.uploads.stagingPrefix,
            userRoot: config.uploads.userLibraryPrefix
              ? {
                  bucket: config.uploads.userLibraryBucket,
                  prefix: config.uploads.userLibraryPrefix,
                }
              : undefined,
          }
        : { mediaBucket: config.s3?.bucket ?? "" },
    }),
    oauth: createOAuth({
      db,
      now,
      idleDays: config.auth.sessionIdleDays,
      maxDays: config.auth.sessionMaxDays,
      adminEnabled: () => config.mcp?.admin ?? true,
    }),
    passkeys: createPasskeys({ db, now }),
    passkeyCeremonies: createPasskeyCeremonies(now),
    audit,
    setup: createSetup({ db, now }),
    housekeeping: createHousekeeping({
      db,
      now,
      audit,
      auditRetentionDays: config.auth.auditRetentionDays,
    }),
    rateLimiters: createAuthRateLimiters(now),
    legacyCookieCutoverAt: legacyCookieCutover(db, now()),
    now,
    transaction: (fn) => immediate(db, () => fn()),
  };
}
