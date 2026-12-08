/**
 * The only outbound HTTP client of podcast code (phase 4 spec 4a.4, hard rule 5). Applies the URL
 * policy and the address policy on the first URL and on every redirect hop, resolves each name once
 * and connects to the very address that was validated (so DNS rebinding cannot swap it between
 * check and connect), ignores proxy environment variables, sends no cookies, `Referer` or
 * `Authorization`, and caps time and bytes. Errors carry the host only: never the query string, the
 * resolved address or which rule fired.
 *
 * The transport and the resolver are injected so tests can fake them.
 */
import { promises as dns } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable, Transform } from "node:stream";
import zlib from "node:zlib";
import {
  type AllowList,
  anyBlocked,
  checkUrl,
  EMPTY_ALLOW_LIST,
  type UrlRejection,
} from "./ssrf.js";

export type FetchErrorCode =
  | "blocked_url"
  | "blocked_address"
  | "too_many_redirects"
  | "timeout"
  | "too_large"
  | "dns_failed"
  | "connect_failed"
  | "tls_failed"
  | "bad_status"
  | "bad_encoding";

export class FetchError extends Error {
  constructor(
    readonly code: FetchErrorCode,
    /** Host name only. */
    readonly host: string,
    readonly status?: number,
  ) {
    super(host ? `${code} (${host})` : code);
    this.name = "FetchError";
  }
}

export type FetchPurpose =
  | "poll"
  | "cover"
  | "play"
  | "download"
  | "preserve"
  | "extract"
  | "search"
  | "drive"
  | "oauth"
  | "sponsorblock"
  | "youtube"
  | "youtube_media";
export type FetchOutcome =
  | "ok"
  | "blocked"
  | "timeout"
  | "too_large"
  | "upstream_4xx"
  | "upstream_5xx"
  | "error";
export type BlockStage = "url" | "port" | "dns" | "redirect" | "host";

export interface FetchObserver {
  fetch(purpose: FetchPurpose, outcome: FetchOutcome): void;
  bytes(purpose: FetchPurpose, n: number): void;
  blocked(stage: BlockStage): void;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}
export type Resolver = (host: string) => Promise<ResolvedAddress[]>;

export interface TransportRequest {
  protocol: "http:" | "https:";
  /** The validated address to connect to. */
  address: string;
  family: 4 | 6;
  port: number;
  /** Value of the `Host` header (the original name). */
  hostHeader: string;
  /** TLS SNI: the original name (unset for IP literals). */
  servername?: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  connectTimeoutMs: number;
  /** Request body (Google client only; podcast fetches are bodiless). A stream is piped, never buffered. */
  body?: Buffer | string | Readable;
}

export interface TransportResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Readable;
}
export type Transport = (req: TransportRequest, signal: AbortSignal) => Promise<TransportResponse>;

export const defaultResolver: Resolver = async (host) => {
  const rows = await dns.lookup(host, { all: true, verbatim: true });
  return rows.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
};

export const nodeTransport: Transport = (r, signal) =>
  new Promise((resolve, reject) => {
    const mod = r.protocol === "https:" ? https : http;
    const req = mod.request({
      host: r.address,
      port: r.port,
      family: r.family,
      method: r.method,
      path: r.path,
      headers: { ...r.headers, host: r.hostHeader },
      servername: r.servername,
      agent: false,
      // The address is already validated; make sure nothing resolves the name a second time.
      lookup: ((_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) =>
        opts?.all
          ? cb(null, [{ address: r.address, family: r.family }])
          : cb(null, r.address, r.family)) as never,
    });
    let timer: NodeJS.Timeout | undefined;
    req.on("socket", (socket) => {
      if (!socket.connecting) return;
      timer = setTimeout(
        () => req.destroy(Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" })),
        r.connectTimeoutMs,
      );
      socket.once("connect", () => clearTimeout(timer));
    });
    req.on("response", (res) => {
      clearTimeout(timer);
      resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res });
    });
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    const onAbort = () => req.destroy(new Error("aborted"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    if (r.body !== undefined && typeof r.body === "object" && "pipe" in r.body) {
      r.body.once("error", (e) => req.destroy(e));
      r.body.pipe(req);
    } else {
      req.end(r.body as Buffer | string | undefined);
    }
  });

export interface SafeFetchDeps {
  allow?: AllowList;
  userAgent: string;
  resolver?: Resolver;
  transport?: Transport;
  observer?: FetchObserver;
  /**
   * Exact host allow-list (PHASE6-SPEC 6a.3), applied after the URL policy on the first request and
   * on every redirect hop. Unset (podcasts): any host the URL and address policies accept.
   */
  allowHosts?: readonly string[];
  /** Host suffixes (for example `.googleusercontent.com`) accepted for redirect targets only. */
  redirectHostSuffixes?: readonly string[];
  /** Refuse `http:` and any port but 443 (except hosts named by `allow`). */
  httpsOnly?: boolean;
  /** With `httpsOnly`: no exception for hosts named by `allow` (they only escape the address rule). */
  httpsOnlyStrict?: boolean;
}

/** Request headers the Google client may add; everything else is dropped. */
const EXTRA_HEADERS = new Set([
  "authorization",
  "content-type",
  "content-range",
  "x-upload-content-type",
  "x-upload-content-length",
]);

export interface SafeFetchOptions {
  url: string;
  purpose: FetchPurpose;
  method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Request body for non-GET methods. Such requests are never redirected. A stream needs `bodyLength`. */
  body?: Buffer | string | Readable;
  /** Exact byte length of a stream body (sent as `Content-Length`). */
  bodyLength?: number;
  /**
   * Allow-listed extra headers (`authorization`, `content-type`, ...). `authorization` is sent to
   * the host of the first URL only and is dropped on any cross-host redirect hop.
   */
  extraHeaders?: Record<string, string>;
  /** Return the (capped) body of 4xx/5xx responses instead of discarding it. */
  keepErrorBody?: boolean;
  /** Only these are ever forwarded: conditional and range headers. */
  headers?: {
    "if-none-match"?: string;
    "if-modified-since"?: string;
    range?: string;
    "if-range"?: string;
    accept?: string;
  };
  /** Decoded-byte cap. Exceeding it aborts mid-stream (also when `Content-Length` lies). */
  maxBytes?: number;
  /** Whole-fetch limit including the body (feeds: 30 s). Enclosure streams have none. */
  totalTimeoutMs?: number;
  /** Request headers limit (default 15 s). */
  headersTimeoutMs?: number;
  /** DNS plus connect limit (default 10 s). */
  connectTimeoutMs?: number;
  /** Idle socket limit between body chunks (default 30 s). */
  idleTimeoutMs?: number;
  /**
   * Minimum body throughput: the fetch aborts with `timeout` when a whole window
   * (`throughputWindowMs`, default 60 s) passes with fewer than this many bytes per second.
   * Catches a publisher that trickles a byte just often enough to avoid the idle limit.
   */
  minBytesPerSec?: number;
  throughputWindowMs?: number;
  maxRedirects?: number;
  /** Request and decode gzip/deflate (feeds, JSON). Media is fetched as `identity`. */
  decode?: boolean;
  signal?: AbortSignal;
}

export interface SafeResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** Decoded and capped. Always consume or destroy it. */
  body: Readable;
  /** Final URL after redirects. A secret for private feeds: never log it. */
  finalUrl: URL;
  host: string;
  /** A 301/308 on the first hop, with the (policy-checked) target. */
  firstHop: { status: number; url: string } | null;
  redirects: number;
  /** Declared `Content-Length` of an unencoded body. */
  contentLength: number | null;
  destroy(): void;
}

export type SafeFetch = (opts: SafeFetchOptions) => Promise<SafeResponse>;

const REDIRECT = new Set([301, 302, 303, 307, 308]);

function classifyNetError(err: unknown): FetchErrorCode {
  const code = (err as { code?: string } | null)?.code ?? "";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_NODATA") return "dns_failed";
  if (code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT") return "timeout";
  if (
    code.startsWith("ERR_TLS") ||
    code.startsWith("ERR_SSL") ||
    code.includes("CERT") ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    code === "SELF_SIGNED_CERT_IN_CHAIN" ||
    code === "EPROTO"
  ) {
    return "tls_failed";
  }
  return "connect_failed";
}

const outcomeOf = (e: FetchError): FetchOutcome =>
  e.code === "blocked_url" || e.code === "blocked_address"
    ? "blocked"
    : e.code === "timeout"
      ? "timeout"
      : e.code === "too_large"
        ? "too_large"
        : "error";

const num = (v: string | string[] | undefined): number | null => {
  const s = Array.isArray(v) ? v[0] : v;
  if (s === undefined || !/^\d+$/.test(s.trim())) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
};

export function createSafeFetch(deps: SafeFetchDeps): SafeFetch {
  const allow = deps.allow ?? EMPTY_ALLOW_LIST;
  const resolver = deps.resolver ?? defaultResolver;
  const transport = deps.transport ?? nodeTransport;
  const obs = deps.observer;

  const refuse = (rej: UrlRejection, host: string, hop: number): never => {
    const stage = hop > 0 ? "redirect" : rej.kind === "blocked" ? rej.stage : "url";
    // A redirect to a bad scheme counts too: a spike of redirect refusals is worth an alert.
    if (rej.kind === "blocked" || hop > 0) obs?.blocked(stage);
    // Syntax problems are policy refusals too: the caller maps them to the same surface.
    throw new FetchError("blocked_url", host);
  };

  return async function safeFetch(opts) {
    const method = opts.method ?? "GET";
    const maxRedirects = opts.maxRedirects ?? 5;
    const connectMs = opts.connectTimeoutMs ?? 10_000;
    const headersMs = opts.headersTimeoutMs ?? 15_000;
    const idleMs = opts.idleTimeoutMs ?? 30_000;
    const decode = opts.decode ?? true;
    let reported = false;
    const report = (o: FetchOutcome) => {
      if (reported) return;
      reported = true;
      obs?.fetch(opts.purpose, o);
    };

    const master = new AbortController();
    let currentHost = "";
    const abortWith = (e: FetchError) => {
      if (!master.signal.aborted) master.abort(e);
    };
    let totalTimer: NodeJS.Timeout | undefined;
    if (opts.totalTimeoutMs) {
      totalTimer = setTimeout(
        () => abortWith(new FetchError("timeout", currentHost)),
        opts.totalTimeoutMs,
      );
    }
    const onCallerAbort = () => abortWith(new FetchError("connect_failed", currentHost));
    if (opts.signal) {
      if (opts.signal.aborted) onCallerAbort();
      else opts.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const cleanup = () => {
      clearTimeout(totalTimer);
      opts.signal?.removeEventListener("abort", onCallerAbort);
    };

    /** Race `p` against a timer and the master signal; a timeout aborts the hop. */
    const guarded = async <T>(p: Promise<T>, ms: number, hop: AbortController): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      try {
        return await Promise.race([
          p,
          new Promise<never>((_, rej) => {
            timer = setTimeout(() => {
              const e = new FetchError("timeout", currentHost);
              hop.abort(e);
              rej(e);
            }, ms);
            onAbort = () => {
              const reason = master.signal.reason;
              rej(reason instanceof FetchError ? reason : new FetchError("timeout", currentHost));
            };
            if (master.signal.aborted) onAbort();
            else master.signal.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } finally {
        clearTimeout(timer);
        if (onAbort) master.signal.removeEventListener("abort", onAbort);
        p.catch(() => undefined);
      }
    };

    let firstHop: SafeResponse["firstHop"] = null;
    let firstHost: string | null = null;
    try {
      let current = opts.url;
      for (let hop = 0; ; hop++) {
        if (hop > maxRedirects) throw new FetchError("too_many_redirects", currentHost);
        const checked = checkUrl(current, { allow });
        if (!checked.ok) {
          return refuse(checked, hop === 0 ? "" : currentHost, hop);
        }
        currentHost = checked.host;
        if (deps.httpsOnly && (deps.httpsOnlyStrict || !checked.allowListed)) {
          if (checked.url.protocol !== "https:" || checked.port !== 443) {
            obs?.blocked(hop > 0 ? "redirect" : "port");
            throw new FetchError("blocked_url", checked.host);
          }
        }
        if (deps.allowHosts) {
          const exact = deps.allowHosts.includes(checked.host);
          const viaSuffix =
            hop > 0 && (deps.redirectHostSuffixes ?? []).some((s) => checked.host.endsWith(s));
          if (!exact && !viaSuffix) {
            obs?.blocked(hop > 0 ? "redirect" : "host");
            throw new FetchError("blocked_url", checked.host);
          }
        }
        firstHost ??= checked.host;
        const hopAc = new AbortController();
        const onMaster = () => hopAc.abort(master.signal.reason);
        master.signal.addEventListener("abort", onMaster, { once: true });

        // Resolve once, judge every address, connect to a validated one.
        let candidates: ResolvedAddress[];
        if (checked.ipLiteral) {
          const family = isIP(checked.host) === 6 ? 6 : 4;
          candidates = [{ address: checked.host, family }];
        } else {
          let rows: ResolvedAddress[];
          try {
            rows = await guarded(resolver(checked.host), connectMs, hopAc);
          } catch (e) {
            if (e instanceof FetchError) throw e;
            throw new FetchError("dns_failed", checked.host);
          }
          if (rows.length === 0) throw new FetchError("dns_failed", checked.host);
          if (
            !checked.allowListed &&
            anyBlocked(
              rows.map((r) => r.address),
              allow.addressAllowed,
            )
          ) {
            obs?.blocked(hop > 0 ? "redirect" : "dns");
            throw new FetchError("blocked_address", checked.host);
          }
          candidates = rows;
        }

        const url = checked.url;
        const headers: Record<string, string> = {
          "user-agent": deps.userAgent,
          accept: opts.headers?.accept ?? "*/*",
          "accept-encoding": decode ? "gzip, deflate" : "identity",
          connection: "close",
        };
        for (const k of ["if-none-match", "if-modified-since", "range", "if-range"] as const) {
          const v = opts.headers?.[k];
          if (v !== undefined) headers[k] = v;
        }
        for (const [k, v] of Object.entries(opts.extraHeaders ?? {})) {
          const name = k.toLowerCase();
          if (!EXTRA_HEADERS.has(name)) continue;
          // A bearer credential never leaves the host it was meant for.
          if (name === "authorization" && checked.host !== firstHost) continue;
          headers[name] = v;
        }
        if (opts.body !== undefined) {
          headers["content-length"] =
            typeof opts.body === "string" || Buffer.isBuffer(opts.body)
              ? String(Buffer.byteLength(opts.body))
              : String(opts.bodyLength ?? 0);
        }
        let res: TransportResponse | undefined;
        let lastErr: unknown;
        for (const cand of candidates) {
          const treq: TransportRequest = {
            protocol: url.protocol as "http:" | "https:",
            address: cand.address,
            family: cand.family,
            port: checked.port,
            hostHeader: url.host,
            servername: checked.ipLiteral ? undefined : checked.host,
            path: `${url.pathname}${url.search}`,
            method,
            headers,
            connectTimeoutMs: connectMs,
            body: opts.body,
          };
          try {
            res = await guarded(transport(treq, hopAc.signal), headersMs, hopAc);
            break;
          } catch (e) {
            lastErr = e;
            if (e instanceof FetchError) throw e;
          }
        }
        master.signal.removeEventListener("abort", onMaster);
        if (!res) throw new FetchError(classifyNetError(lastErr), checked.host);

        // Redirect: re-check the target from the top of the loop.
        const loc = res.headers.location;
        if (REDIRECT.has(res.status) && typeof loc === "string" && loc !== "") {
          res.body.destroy();
          // A body-carrying request is never replayed to another URL.
          if (method !== "GET" && method !== "HEAD") {
            throw new FetchError("blocked_url", checked.host);
          }
          let next: URL;
          try {
            next = new URL(loc, url);
          } catch {
            throw new FetchError("blocked_url", checked.host);
          }
          if (hop === 0 && (res.status === 301 || res.status === 308)) {
            firstHop = { status: res.status, url: next.href };
          }
          current = next.href;
          continue;
        }

        return finish(res, url, checked.host, hop);
      }
    } catch (err) {
      cleanup();
      const fe =
        err instanceof FetchError
          ? err
          : master.signal.reason instanceof FetchError
            ? master.signal.reason
            : new FetchError(classifyNetError(err), currentHost);
      report(outcomeOf(fe));
      throw fe;
    }

    function finish(res: TransportResponse, url: URL, host: string, hops: number): SafeResponse {
      const encRaw = res.headers["content-encoding"];
      const enc = (Array.isArray(encRaw) ? encRaw[0] : encRaw)?.trim().toLowerCase() ?? "identity";
      const gz = enc === "gzip" || enc === "x-gzip";
      const df = enc === "deflate";
      const identity = enc === "identity" || enc === "";
      if (!identity && !(decode && (gz || df))) {
        res.body.destroy();
        cleanup();
        report("error");
        throw new FetchError("bad_encoding", host);
      }
      const declared = identity ? num(res.headers["content-length"]) : null;
      if (res.status >= 400 && !opts.keepErrorBody) {
        res.body.destroy();
        cleanup();
        report(res.status >= 500 ? "upstream_5xx" : "upstream_4xx");
        return {
          status: res.status,
          headers: res.headers,
          body: Readable.from([]),
          finalUrl: url,
          host,
          firstHop,
          redirects: hops,
          contentLength: declared,
          destroy: () => undefined,
        };
      }
      if (opts.maxBytes !== undefined && declared !== null && declared > opts.maxBytes) {
        res.body.destroy();
        cleanup();
        report("too_large");
        throw new FetchError("too_large", host);
      }

      let total = 0;
      let idle: NodeJS.Timeout | undefined;
      const capper = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          total += chunk.length;
          obs?.bytes(opts.purpose, chunk.length);
          if (opts.maxBytes !== undefined && total > opts.maxBytes) {
            cb(new FetchError("too_large", host));
            return;
          }
          armIdle();
          cb(null, chunk);
        },
        flush(cb) {
          if (declared !== null && total !== declared && method !== "HEAD") {
            cb(new FetchError("connect_failed", host));
            return;
          }
          cb();
        },
      });
      const decoder: Transform | null = gz ? zlib.createGunzip() : df ? zlib.createInflate() : null;
      const fail = (e: unknown) => {
        if (capper.destroyed) return;
        capper.destroy(
          e instanceof FetchError
            ? e
            : master.signal.reason instanceof FetchError
              ? master.signal.reason
              : new FetchError(classifyNetError(e), host),
        );
      };
      const armIdle = () => {
        clearTimeout(idle);
        idle = setTimeout(() => fail(new FetchError("timeout", host)), idleMs);
      };
      armIdle();
      let slowTimer: NodeJS.Timeout | undefined;
      if (opts.minBytesPerSec) {
        const windowMs = opts.throughputWindowMs ?? 60_000;
        const minBytes = (opts.minBytesPerSec * windowMs) / 1000;
        let last = 0;
        slowTimer = setInterval(() => {
          if (total - last < minBytes) fail(new FetchError("timeout", host));
          last = total;
        }, windowMs);
        slowTimer.unref();
      }
      const onAbort = () => fail(master.signal.reason);
      if (master.signal.aborted) onAbort();
      else master.signal.addEventListener("abort", onAbort, { once: true });
      res.body.on("error", fail);
      res.body.on("close", () => {
        if (!res.body.readableEnded) fail(new FetchError("connect_failed", host));
      });
      if (decoder) {
        decoder.on("error", () => fail(new FetchError("bad_encoding", host)));
        res.body.pipe(decoder).pipe(capper);
      } else {
        res.body.pipe(capper);
      }
      let ended = false;
      capper.on("end", () => {
        ended = true;
        report("ok");
      });
      capper.on("error", (e) => {
        if (!ended) report(e instanceof FetchError ? outcomeOf(e) : "error");
      });
      capper.on("close", () => {
        clearTimeout(idle);
        clearInterval(slowTimer);
        master.signal.removeEventListener("abort", onAbort);
        cleanup();
        res.body.destroy();
        decoder?.destroy();
      });
      return {
        status: res.status,
        headers: res.headers,
        body: capper,
        finalUrl: url,
        host,
        firstHop,
        redirects: hops,
        contentLength: declared,
        destroy: () => capper.destroy(),
      };
    }
  };
}

/** Collect a response body (already capped by `maxBytes`) into memory. */
export async function readAll(res: SafeResponse): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of res.body) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}
