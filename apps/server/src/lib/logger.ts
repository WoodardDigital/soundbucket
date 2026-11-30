import { type Logger, type LoggerOptions as LoggerOptions_, pino } from "pino";

export type { Logger } from "pino";

export interface LoggerOptions {
  level: string;
  pretty?: boolean;
  /** Write logs to stderr instead of stdout (CLI commands whose stdout carries results). */
  stderr?: boolean;
}

/** Phase 6 (PHASE6-SPEC rule 2): every Google secret field name, at top level and one level down. */
const DRIVE_SECRET_FIELDS = [
  "clientSecret",
  "client_secret",
  "refreshToken",
  "refresh_token",
  "accessToken",
  "access_token",
  "privateKey",
  "private_key",
  "authorizationCode",
  "codeVerifier",
  "code_verifier",
  "oauthState",
  "sessionUri",
  "session_uri",
  "serviceAccountKey",
  "probeToken",
];

/** Phase 7 (PHASE7-SPEC rule 3): the Lidarr API key and webhook password. */
const LIDARR_SECRET_FIELDS = ["apiKey", "api_key", "webhookPassword"];

export const REDACT_PATHS = [
  ...DRIVE_SECRET_FIELDS,
  ...DRIVE_SECRET_FIELDS.map((f) => `*.${f}`),
  ...LIDARR_SECRET_FIELDS,
  ...LIDARR_SECRET_FIELDS.map((f) => `*.${f}`),
  'req.headers["x-api-key"]',
  'headers["x-api-key"]',
  "secretAccessKey",
  "accessKeyId",
  "password",
  "token",
  "authorization",
  "*.secretAccessKey",
  "*.accessKeyId",
  "*.password",
  "*.token",
  "*.authorization",
  "req.headers.authorization",
  "headers.authorization",
];

export function createLogger(opts: LoggerOptions): Logger {
  const options: LoggerOptions_ = {
    level: opts.level,
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    ...(opts.pretty
      ? {
          transport: {
            target: "pino-pretty",
            options: {
              colorize: true,
              translateTime: "SYS:standard",
              ...(opts.stderr ? { destination: 2 } : {}),
            },
          },
        }
      : {}),
  };
  return opts.stderr && !opts.pretty ? pino(options, pino.destination(2)) : pino(options);
}

/** Logger that discards everything (tests). */
export function createSilentLogger(): Logger {
  return pino({ level: "silent" });
}
