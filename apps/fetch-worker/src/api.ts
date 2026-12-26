/** The worker protocol client (YOUTUBE-ADSKIP-SPEC 10.2). Only outbound HTTPS requests, only to the server. */
import { scrub } from "./log.js";

export const PROTOCOL = 1;

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(`${status} ${code}`);
    this.name = "ApiError";
  }
}

export interface Job {
  jobId: string;
  leaseId: string;
  kind: "audio" | "list";
  videoId?: string;
  options?: { audioOnly: boolean; maxBytes: number; maxSeconds: number | null };
  source?: {
    mode: "resolve" | "list";
    kind: "channel" | "playlist" | "handle";
    id?: string;
    handle?: string;
    limit?: number;
  };
  leaseExpiresAt: number;
}

export interface HelloReply {
  protocol: number;
  workerId: string;
  enabled: boolean;
  limits: {
    chunkBytes: number;
    leaseSeconds: number;
    claimWaitSeconds: number;
    heartbeatSeconds: number;
  };
}

export function createClient(o: { serverUrl: string; token: string; fetchImpl?: typeof fetch }) {
  const f = o.fetchImpl ?? fetch;
  const headers = (extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${o.token}`,
    "x-sb-worker-version": String(PROTOCOL),
    ...extra,
  });

  async function req(
    method: string,
    path: string,
    init: {
      body?: Uint8Array;
      json?: unknown;
      headers?: Record<string, string>;
      signal?: AbortSignal;
      timeoutMs?: number;
    } = {},
  ): Promise<Response> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), init.timeoutMs ?? 60_000);
    init.signal?.addEventListener("abort", () => ac.abort(), { once: true });
    try {
      return await f(`${o.serverUrl}${path}`, {
        method,
        headers: headers({
          ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
          ...init.headers,
        }),
        body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
        redirect: "error", // the token never follows a redirect
        signal: ac.signal,
      });
    } catch (e) {
      // Network errors can echo the URL; never the token, but scrub in any case.
      throw new Error(scrub(`request failed: ${(e as Error).name}`));
    } finally {
      clearTimeout(timer);
    }
  }

  async function json<T>(res: Response): Promise<T> {
    if (res.ok) return res.status === 204 ? ({} as T) : ((await res.json()) as T);
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const err = (body.error ?? {}) as Record<string, unknown>;
    throw new ApiError(res.status, typeof err.code === "string" ? err.code : "error", err);
  }

  return {
    hello: (
      info: { version: string; ytdlpVersion?: string; platform?: string },
      signal?: AbortSignal,
    ) =>
      req("POST", "/api/worker/v1/hello", { json: info, signal }).then((r) => json<HelloReply>(r)),

    /** A job, or null (with how long to wait, in seconds, when the server said). */
    async claim(
      kinds: ("audio" | "list")[],
      signal?: AbortSignal,
    ): Promise<{ job: Job | null; retryAfterSec: number | null }> {
      const res = await req("POST", "/api/worker/v1/jobs/claim", {
        json: { kinds },
        signal,
        timeoutMs: 45_000,
      });
      if (res.status === 204) {
        const ra = Number(res.headers.get("retry-after"));
        return { job: null, retryAfterSec: Number.isFinite(ra) && ra > 0 ? ra : null };
      }
      return { job: await json<Job>(res), retryAfterSec: null };
    },

    heartbeat: (jobId: string, leaseId: string, signal?: AbortSignal) =>
      req("POST", `/api/worker/v1/jobs/${jobId}/heartbeat`, { json: { leaseId }, signal }).then(
        (r) => json<{ leaseExpiresAt: number }>(r),
      ),

    uploadStatus: (jobId: string, leaseId: string, signal?: AbortSignal) =>
      req("GET", `/api/worker/v1/jobs/${jobId}/upload`, {
        headers: { "x-lease-id": leaseId },
        signal,
      }).then((r) => json<{ receivedBytes: number }>(r)),

    putChunk: (
      jobId: string,
      leaseId: string,
      offset: number,
      chunk: Buffer,
      signal?: AbortSignal,
    ) =>
      req("PUT", `/api/worker/v1/jobs/${jobId}/upload?offset=${offset}`, {
        // A view of the same memory: the chunk (up to 95 MB) is not copied again.
        body: new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        headers: { "x-lease-id": leaseId, "content-type": "application/octet-stream" },
        signal,
        timeoutMs: 10 * 60_000,
      }).then((r) => json<{ receivedBytes: number }>(r)),

    complete: (jobId: string, body: Record<string, unknown>, signal?: AbortSignal) =>
      req("POST", `/api/worker/v1/jobs/${jobId}/complete`, {
        json: body,
        signal,
        timeoutMs: 15 * 60_000,
      }).then((r) => json<{ ok: true }>(r)),

    fail: (
      jobId: string,
      body: { leaseId: string; code: string; retryable: boolean; detail?: string },
    ) =>
      req("POST", `/api/worker/v1/jobs/${jobId}/fail`, { json: body }).then((r) =>
        json<{ ok: true }>(r),
      ),
  };
}

export type Client = ReturnType<typeof createClient>;
