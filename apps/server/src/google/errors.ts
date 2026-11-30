/**
 * The only place Google responses are interpreted (PHASE6-SPEC 6a.3 table). Google error bodies are
 * never forwarded or logged: the result carries a mapped `kind` and a sanitised `reason` token only.
 */
export type GoogleErrorKind =
  | "token_expired"
  | "grant_revoked"
  | "client_invalid"
  | "rate_limited"
  | "quota_day"
  | "download_quota"
  | "drive_full"
  | "not_found"
  | "unplayable"
  | "token_invalid"
  | "transient"
  | "resume_incomplete"
  | "bad_request"
  /** The transport policy refused the request (host, address, scheme). A bug or an attack. */
  | "blocked";

export interface Classified {
  kind: GoogleErrorKind;
  retryable: boolean;
  retryAfterMs: number | null;
  /** Google's machine reason (`rateLimitExceeded`, `invalid_grant`, ...), sanitised. */
  reason: string;
}

export class GoogleError extends Error {
  constructor(
    readonly kind: GoogleErrorKind,
    readonly reason: string,
    readonly status: number | null = null,
    readonly retryAfterMs: number | null = null,
  ) {
    // The message is a code, never Google's text.
    super(`google_${kind}${reason ? `:${reason}` : ""}`);
    this.name = "GoogleError";
  }
}

const REASON_SHAPE = /^[A-Za-z0-9_.-]{1,48}$/;
const cleanReason = (v: unknown): string =>
  typeof v === "string" && REASON_SHAPE.test(v) ? v : "";

/** Drive v3: `{error:{code, errors:[{reason}]}}`; OAuth: `{error:"invalid_grant"}`. */
export function reasonOf(body: unknown): string {
  if (typeof body !== "object" || body === null) return "";
  const err = (body as { error?: unknown }).error;
  if (typeof err === "string") return cleanReason(err);
  if (typeof err === "object" && err !== null) {
    const list = (err as { errors?: unknown }).errors;
    if (Array.isArray(list) && list.length > 0) {
      const r = cleanReason((list[0] as { reason?: unknown })?.reason);
      if (r) return r;
    }
    return cleanReason((err as { status?: unknown }).status);
  }
  return "";
}

/** `Retry-After` as milliseconds (delta-seconds or an HTTP date), or null. */
export function parseRetryAfter(
  value: string | string[] | undefined,
  nowMs: number,
): number | null {
  const v = (Array.isArray(value) ? value[0] : value)?.trim();
  if (!v) return null;
  if (/^\d+$/.test(v)) return Math.min(Number(v), 3600) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.min(Math.max(t - nowMs, 0), 3_600_000);
}

const RATE = new Set(["rateLimitExceeded", "userRateLimitExceeded", "sharingRateLimitExceeded"]);
const DAILY = new Set(["dailyLimitExceeded", "quotaExceeded", "dailyLimitExceededUnreg"]);
const UNPLAYABLE = new Set(["cannotDownloadAbusiveFile", "fileNotDownloadable"]);

/** Classify a Drive API response (status >= 300). */
export function classify(
  status: number,
  body: unknown,
  retryAfterMs: number | null = null,
): Classified {
  const reason = reasonOf(body);
  const mk = (kind: GoogleErrorKind, retryable = false): Classified => ({
    kind,
    retryable,
    retryAfterMs,
    reason,
  });
  if (status === 308) return mk("resume_incomplete");
  if (status === 401) return mk("token_expired", true);
  if (status === 429) return mk("rate_limited", true);
  if (status === 410) return mk("token_invalid");
  if (status === 403) {
    if (RATE.has(reason)) return mk("rate_limited", true);
    if (DAILY.has(reason)) return mk("quota_day");
    if (reason === "downloadQuotaExceeded") return mk("download_quota");
    if (reason === "storageQuotaExceeded") return mk("drive_full");
    if (UNPLAYABLE.has(reason)) return mk("unplayable");
    return mk("not_found"); // insufficientFilePermissions, forbidden, anything unrecognised
  }
  if (status === 404) return mk("not_found");
  if (status === 400) return mk(reason === "invalid" ? "token_invalid" : "bad_request");
  if (status >= 500) return mk("transient", true);
  return mk("bad_request");
}

/** Classify a token or revoke endpoint response (`{error:"invalid_grant"}`). */
export function classifyTokenError(status: number, body: unknown): Classified {
  const reason = reasonOf(body);
  const mk = (kind: GoogleErrorKind, retryable = false): Classified => ({
    kind,
    retryable,
    retryAfterMs: null,
    reason,
  });
  if (reason === "invalid_grant") return mk("grant_revoked");
  if (
    reason === "invalid_client" ||
    reason === "unauthorized_client" ||
    reason === "deleted_client" ||
    reason === "invalid_request"
  ) {
    return mk("client_invalid");
  }
  if (status === 429) return mk("rate_limited", true);
  if (status >= 500) return mk("transient", true);
  return mk("bad_request");
}

/** Backoff: `min(32 s, 1 s * 2^n) * random(0.5..1)`, honouring a larger `Retry-After`. */
export function backoffMs(
  attempt: number,
  retryAfterMs: number | null,
  random: () => number,
): number {
  const base = Math.min(32_000, 1000 * 2 ** attempt) * (0.5 + random() * 0.5);
  return Math.max(base, retryAfterMs ?? 0);
}
