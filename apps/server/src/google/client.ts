/**
 * The Google HTTP client (PHASE6-SPEC 6a.3): auth, per-credential rate limit, retry with backoff and
 * error mapping over the SSRF-checked `safeFetch`. It is the only code that talks to Google. Tokens
 * are reached through `withAccessToken` only, so no caller can keep one.
 */
import type { Readable } from "node:stream";
import {
  createSafeFetch,
  FetchError,
  type FetchObserver,
  type Resolver,
  type SafeFetch,
  type SafeResponse,
  type Transport,
} from "../podcasts/safe-fetch.js";
import { type GoogleEndpoints, googleFetchPolicy } from "./endpoints.js";
import {
  backoffMs,
  classify,
  classifyTokenError,
  GoogleError,
  type GoogleErrorKind,
  parseRetryAfter,
} from "./errors.js";
import type { DriveMetrics, DriveOp, DriveOutcome } from "./metrics.js";
import type { CredentialLimiters } from "./rate.js";

/** Who a request is made for. `bearer` is used as is (a token just obtained, not yet stored). */
export interface Auth {
  credentialId: string;
  bearer?: string;
}

export type TokenProvider = <T>(
  credentialId: string,
  fn: (accessToken: string) => Promise<T>,
  opts?: { fresh?: boolean },
) => Promise<T>;

export interface GoogleClientDeps {
  endpoints: GoogleEndpoints;
  limiters: CredentialLimiters;
  metrics?: DriveMetrics;
  userAgent: string;
  /** Injected for tests (fake DNS, fake transport). */
  resolver?: Resolver;
  transport?: Transport;
  /** Replace the whole fetch (unit tests of the retry logic). */
  fetch?: SafeFetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface RequestOptions {
  op: DriveOp;
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  url: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  range?: string;
  /** 8 MiB for JSON; the caller bounds streams. */
  maxBytes?: number;
  signal?: AbortSignal;
  /** Statuses that are returned to the caller instead of thrown (resumable PUT: 308). */
  passStatuses?: readonly number[];
  idleTimeoutMs?: number;
  /** Time to response headers; an upload part sends its whole body first, so it raises this. */
  headersTimeoutMs?: number;
}

/** A streamed request body: sent once, never retried (a stream cannot be replayed). */
export interface UploadOptions extends Omit<RequestOptions, "body"> {
  body: Readable;
  bodyLength: number;
}

const JSON_CAP = 8 * 1024 * 1024;
const ERROR_BODY_CAP = 64 * 1024;
const MAX_RATE_RETRIES = 5;
const MAX_TRANSIENT_RETRIES = 4;

const outcomeOf = (k: GoogleErrorKind): DriveOutcome => {
  switch (k) {
    case "rate_limited":
      return "rate_limited";
    case "quota_day":
    case "download_quota":
    case "drive_full":
      return "quota";
    case "token_expired":
    case "grant_revoked":
    case "client_invalid":
      return "auth";
    case "transient":
      return "transient";
    case "blocked":
      return "refused";
    default:
      return "not_found";
  }
};

async function readCapped(res: SafeResponse, cap: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of res.body) {
    const b = c as Buffer;
    n += b.length;
    if (n > cap) {
      res.destroy();
      throw new GoogleError("bad_request", "too_large");
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

const parseJson = (b: Buffer): unknown => {
  if (b.length === 0) return null;
  try {
    return JSON.parse(b.toString("utf8"));
  } catch {
    return null;
  }
};

export class GoogleClient {
  readonly endpoints: GoogleEndpoints;
  readonly limiters: CredentialLimiters;
  private readonly fetchFn: SafeFetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;
  private tokenProvider: TokenProvider | null = null;

  constructor(private readonly deps: GoogleClientDeps) {
    this.endpoints = deps.endpoints;
    this.limiters = deps.limiters;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = deps.random ?? Math.random;
    this.now = deps.now ?? Date.now;
    const observer: FetchObserver = {
      fetch: () => undefined,
      bytes: () => undefined,
      blocked: (stage) =>
        deps.metrics?.ssrfBlocked.inc({
          stage: stage === "dns" ? "address" : stage === "redirect" ? "redirect" : "host",
        }),
    };
    this.fetchFn =
      deps.fetch ??
      createSafeFetch({
        ...googleFetchPolicy(deps.endpoints),
        userAgent: deps.userAgent,
        resolver: deps.resolver,
        transport: deps.transport,
        observer,
      });
  }

  /** Count a refused egress target that the transport never saw (a session URI of the wrong shape). */
  noteBlocked(stage: "session_uri"): void {
    this.deps.metrics?.ssrfBlocked.inc({ stage });
  }

  /** Late binding: the credential service needs this client to refresh, and vice versa. */
  setTokenProvider(p: TokenProvider): void {
    this.tokenProvider = p;
  }

  private record(op: DriveOp, outcome: DriveOutcome, startedAt: number): void {
    this.deps.metrics?.requests.inc({ op, outcome });
    this.deps.metrics?.duration.observe({ op }, (this.now() - startedAt) / 1000);
  }

  /**
   * One transport call, no retry. Network and policy failures become `GoogleError`; a Google error
   * status is returned as a response (its body is read by the caller).
   */
  private async once(
    o: RequestOptions | UploadOptions,
    bearer: string | null,
  ): Promise<SafeResponse> {
    try {
      return await this.fetchFn({
        url: o.url,
        purpose: "drive",
        method: o.method ?? "GET",
        body: o.body,
        bodyLength: "bodyLength" in o ? o.bodyLength : undefined,
        extraHeaders: {
          ...(o.headers ?? {}),
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        headers: o.range ? { range: o.range } : undefined,
        maxBytes: o.maxBytes ?? JSON_CAP,
        decode: o.range === undefined,
        keepErrorBody: true,
        connectTimeoutMs: 10_000,
        headersTimeoutMs: o.headersTimeoutMs ?? 20_000,
        idleTimeoutMs: o.idleTimeoutMs ?? 30_000,
        maxRedirects: 3,
        signal: o.signal,
      });
    } catch (e) {
      if (e instanceof FetchError) {
        if (e.code === "blocked_url" || e.code === "blocked_address") {
          throw new GoogleError("blocked", e.code);
        }
        throw new GoogleError("transient", e.code);
      }
      throw new GoogleError("transient", "network");
    }
  }

  /**
   * Authorised request with the full retry policy. Returns the response for a success (or a
   * `passStatuses` status); throws `GoogleError` otherwise. The caller must consume or destroy the body.
   */
  async request(auth: Auth, o: RequestOptions): Promise<SafeResponse> {
    const started = this.now();
    let rate = 0;
    let transient = 0;
    let refreshed = false;
    for (;;) {
      let res: SafeResponse;
      try {
        await this.deps.limiters.acquire(auth.credentialId);
        res = await this.authorised(auth, o, refreshed);
      } catch (e) {
        if (e instanceof GoogleError) {
          if (e.kind === "transient" && transient < MAX_TRANSIENT_RETRIES) {
            await this.sleep(backoffMs(transient++, null, this.random));
            continue;
          }
          this.record(o.op, outcomeOf(e.kind), started);
        }
        throw e;
      }
      if (res.status < 400 || o.passStatuses?.includes(res.status) || res.status === 308) {
        this.record(o.op, "ok", started);
        return res;
      }
      const body = parseJson(await readCapped(res, ERROR_BODY_CAP).catch(() => Buffer.alloc(0)));
      const retryAfter = parseRetryAfter(res.headers["retry-after"], this.now());
      const c = classify(res.status, body, retryAfter);
      if (c.kind === "token_expired" && !refreshed && !auth.bearer) {
        refreshed = true; // refresh once, retry once
        continue;
      }
      if (c.kind === "rate_limited") {
        this.deps.limiters.penalise(auth.credentialId);
        this.deps.metrics?.rateLimited.inc({
          reason: c.reason === "userRateLimitExceeded" ? "user_rate" : "rate",
        });
        if (rate < MAX_RATE_RETRIES) {
          await this.sleep(backoffMs(rate++, c.retryAfterMs, this.random));
          continue;
        }
      } else if (c.kind === "transient" && transient < MAX_TRANSIENT_RETRIES) {
        await this.sleep(backoffMs(transient++, c.retryAfterMs, this.random));
        continue;
      } else if (c.kind === "quota_day") {
        this.deps.limiters.openCircuit(auth.credentialId);
        this.deps.metrics?.rateLimited.inc({ reason: "daily" });
      } else if (c.kind === "download_quota") {
        this.deps.metrics?.rateLimited.inc({ reason: "download" });
      }
      this.record(o.op, outcomeOf(c.kind), started);
      throw new GoogleError(c.kind, c.reason, res.status, c.retryAfterMs);
    }
  }

  /**
   * One streamed request (an upload part): rate limited and authorised like `request`, but a single
   * attempt, because the body cannot be replayed. Any retry is the caller's, after it asks Google how
   * much arrived. A 401 refreshes the token for the next attempt and surfaces as `transient`.
   */
  async upload(auth: Auth, o: UploadOptions): Promise<SafeResponse> {
    const started = this.now();
    let res: SafeResponse;
    try {
      await this.deps.limiters.acquire(auth.credentialId);
      res = await this.authorised(auth, o, false);
    } catch (e) {
      this.record(o.op, e instanceof GoogleError ? outcomeOf(e.kind) : "transient", started);
      throw e;
    }
    if (res.status < 400 || o.passStatuses?.includes(res.status) || res.status === 308) {
      this.record(o.op, "ok", started);
      return res;
    }
    const body = parseJson(await readCapped(res, ERROR_BODY_CAP).catch(() => Buffer.alloc(0)));
    const c = classify(res.status, body, parseRetryAfter(res.headers["retry-after"], this.now()));
    if (c.kind === "token_expired" && !auth.bearer) {
      await this.tokenProvider?.(auth.credentialId, async () => undefined, { fresh: true });
      this.record(o.op, "auth", started);
      throw new GoogleError("transient", "token_expired", res.status);
    }
    if (c.kind === "rate_limited") {
      this.deps.limiters.penalise(auth.credentialId);
      this.deps.metrics?.rateLimited.inc({
        reason: c.reason === "userRateLimitExceeded" ? "user_rate" : "rate",
      });
    } else if (c.kind === "quota_day") {
      this.deps.limiters.openCircuit(auth.credentialId);
      this.deps.metrics?.rateLimited.inc({ reason: "daily" });
    }
    this.record(o.op, outcomeOf(c.kind), started);
    throw new GoogleError(c.kind, c.reason, res.status, c.retryAfterMs);
  }

  private authorised(
    auth: Auth,
    o: RequestOptions | UploadOptions,
    fresh: boolean,
  ): Promise<SafeResponse> {
    if (auth.bearer) return this.once(o, auth.bearer);
    const provider = this.tokenProvider;
    if (!provider) throw new GoogleError("grant_revoked", "no_token_provider");
    return provider(auth.credentialId, (token) => this.once(o, token), { fresh });
  }

  /** Authorised JSON request. */
  async json<T>(auth: Auth, o: RequestOptions): Promise<T> {
    const res = await this.request(auth, o);
    const buf = await readCapped(res, o.maxBytes ?? JSON_CAP);
    const body = parseJson(buf);
    if (body === null && buf.length > 0) throw new GoogleError("bad_request", "bad_json");
    return body as T;
  }

  /** `application/x-www-form-urlencoded` POST to the token or revoke endpoint (no bearer, no retry storm). */
  async form(
    op: "token" | "revoke",
    url: string,
    params: Record<string, string>,
  ): Promise<{ status: number; body: unknown }> {
    const started = this.now();
    let transient = 0;
    for (;;) {
      try {
        const res = await this.once(
          {
            op,
            method: "POST",
            url,
            body: new URLSearchParams(params).toString(),
            headers: { "content-type": "application/x-www-form-urlencoded" },
            maxBytes: 1024 * 1024,
          },
          null,
        );
        const body = parseJson(await readCapped(res, 1024 * 1024).catch(() => Buffer.alloc(0)));
        if (res.status >= 500 && transient < 2) {
          await this.sleep(backoffMs(transient++, null, this.random));
          continue;
        }
        const ok = res.status < 400;
        const kind = ok ? null : classifyTokenError(res.status, body).kind;
        this.record(op, ok ? "ok" : outcomeOf(kind as GoogleErrorKind), started);
        return { status: res.status, body };
      } catch (e) {
        if (e instanceof GoogleError && e.kind === "transient" && transient < 2) {
          await this.sleep(backoffMs(transient++, null, this.random));
          continue;
        }
        this.record(op, e instanceof GoogleError ? outcomeOf(e.kind) : "transient", started);
        throw e;
      }
    }
  }
}
