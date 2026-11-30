/**
 * One chunk `PUT` with XMLHttpRequest (`upload.onprogress` is the only way to get byte progress for a
 * 50 MiB body). Failures become `ApiError` so callers share the status/code/Retry-After handling.
 */
import { ApiError, parseRetryAfter } from "../api/client";

export type PartOptions = {
  url: string;
  body: Blob;
  onProgress?: (loaded: number) => void;
  signal?: AbortSignal;
  xhrFactory?: () => XMLHttpRequest;
};

export function putPart(opts: PartOptions): Promise<{ part: number; bytes: number }> {
  return new Promise((resolve, reject) => {
    const xhr = (opts.xhrFactory ?? (() => new XMLHttpRequest()))();
    const abortError = () => new DOMException("aborted", "AbortError");
    if (opts.signal?.aborted) {
      reject(abortError());
      return;
    }

    xhr.open("PUT", opts.url);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-SoundBucket-Client", "web");
    xhr.setRequestHeader("Accept", "application/json");

    const onAbort = () => xhr.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => opts.signal?.removeEventListener("abort", onAbort);

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) opts.onProgress?.(e.loaded);
    };
    xhr.onabort = () => {
      done();
      reject(abortError());
    };
    const failNetwork = () => {
      done();
      reject(new ApiError({ kind: "network", message: "Can't reach the server" }));
    };
    xhr.onerror = failNetwork;
    xhr.ontimeout = failNetwork;
    xhr.onload = () => {
      done();
      let data: unknown = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        // non-JSON body (a proxy error page)
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        const d = (data ?? {}) as { part?: number; bytes?: number };
        opts.onProgress?.(opts.body.size);
        resolve({ part: d.part ?? 0, bytes: d.bytes ?? opts.body.size });
        return;
      }
      const e = (data as { error?: { code?: string; message?: string; details?: unknown } } | null)
        ?.error;
      const err = new ApiError({
        kind: "http",
        status: xhr.status,
        code: e?.code ?? "unknown",
        message: e?.message ?? (xhr.statusText || "request failed"),
        retryAfterSec: parseRetryAfter(xhr.getResponseHeader("Retry-After")),
      });
      err.details = e?.details;
      reject(err);
    };
    xhr.send(opts.body);
  });
}
