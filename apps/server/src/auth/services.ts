import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import type { Metrics } from "../metrics.js";
import { type AuditService, createAudit } from "./audit.js";
import { type ChallengesService, createChallenges } from "./challenges.js";
import { type Clock, systemClock } from "./clock.js";
import { createSecrets, type Secrets } from "./crypto.js";
import { createHousekeeping, type Housekeeping } from "./housekeeping.js";
import { createInvites, type InvitesService } from "./invites.js";
import { createLibraries, type LibrariesService } from "./libraries.js";
import { createMfa, type MfaService } from "./mfa.js";
import { createOAuth, type OAuthService } from "./oauth.js";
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
  audit: AuditService;
  setup: SetupService;
  housekeeping: Housekeeping;
  rateLimiters: AuthRateLimiters;
  now: Clock;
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
    audit,
    setup: createSetup({ db, now }),
    housekeeping: createHousekeeping({
      db,
      now,
      audit,
      auditRetentionDays: config.auth.auditRetentionDays,
    }),
    rateLimiters: createAuthRateLimiters(now),
    now,
  };
}
