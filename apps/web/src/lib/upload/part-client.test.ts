import { describe, expect, it, vi } from "vitest";
import type { ApiError } from "../api/client";
import { putPart } from "./part-client";

class FakeXhr {
  method = "";
  url = "";
  headers: Record<string, string> = {};
  withCredentials = false;
  status = 0;
  statusText = "";
  responseText = "";
  respHeaders: Record<string, string> = {};
  upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  sent: Blob | null = null;
  aborted = false;
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k] = v;
  }
  getResponseHeader(k: string) {
    return this.respHeaders[k] ?? null;
  }
  send(body: Blob) {
    this.sent = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  reply(status: number, body: unknown, headers: Record<string, string> = {}) {
    this.status = status;
    this.responseText = typeof body === "string" ? body : JSON.stringify(body);
    this.respHeaders = headers;
    this.onload?.();
  }
}

function run(over: { signal?: AbortSignal; onProgress?: (n: number) => void } = {}) {
  const xhr = new FakeXhr();
  const body = new Blob([new Uint8Array(100)]);
  const p = putPart({
    url: "/api/uploads/u/files/f/parts/2",
    body,
    xhrFactory: () => xhr as unknown as XMLHttpRequest,
    ...over,
  });
  return { xhr, p, body };
}

async function failure(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error("expected a rejection");
}

describe("part client", () => {
  it("PUTs the blob with the right headers and resolves on 200", async () => {
    const { xhr, p, body } = run();
    expect(xhr.method).toBe("PUT");
    expect(xhr.url).toBe("/api/uploads/u/files/f/parts/2");
    expect(xhr.headers["Content-Type"]).toBe("application/octet-stream");
    expect(xhr.headers["X-SoundBucket-Client"]).toBe("web");
    expect(xhr.withCredentials).toBe(true);
    expect(xhr.sent).toBe(body);
    xhr.reply(200, { part: 2, bytes: 100 });
    await expect(p).resolves.toEqual({ part: 2, bytes: 100 });
  });

  it("reports byte progress", async () => {
    const onProgress = vi.fn();
    const { xhr, p } = run({ onProgress });
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 40 } as ProgressEvent);
    xhr.upload.onprogress?.({ lengthComputable: false, loaded: 99 } as ProgressEvent);
    xhr.reply(200, { part: 2, bytes: 100 });
    await p;
    expect(onProgress.mock.calls.map((c) => c[0])).toEqual([40, 100]);
  });

  it("aborts through the signal", async () => {
    const ctrl = new AbortController();
    const { xhr, p } = run({ signal: ctrl.signal });
    ctrl.abort();
    expect(xhr.aborted).toBe(true);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects at once when already aborted", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const { xhr, p } = run({ signal: ctrl.signal });
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(xhr.sent).toBeNull();
  });

  it("maps a network failure", async () => {
    const { xhr, p } = run();
    xhr.onerror?.();
    const e = await failure(p);
    expect(e.isNetwork).toBe(true);
  });

  it("maps statuses and codes, and reads Retry-After", async () => {
    const cases: [number, string, Record<string, string>][] = [
      [401, "unauthorized", {}],
      [409, "storage_read_only", {}],
      [413, "quota_exceeded", {}],
      [429, "too_many_uploads", { "Retry-After": "5" }],
      [502, "part_corrupt", {}],
    ];
    for (const [status, code, headers] of cases) {
      const { xhr, p } = run();
      xhr.reply(status, { error: { code, message: "m", details: { x: 1 } } }, headers);
      const e = await failure(p);
      expect(e.kind).toBe("http");
      expect(e.status).toBe(status);
      expect(e.code).toBe(code);
      expect(e.details).toEqual({ x: 1 });
      expect(e.retryAfterSec).toBe(headers["Retry-After"] ? 5 : null);
    }
  });

  it("copes with a non-JSON error body", async () => {
    const { xhr, p } = run();
    xhr.reply(502, "<html>bad gateway</html>");
    const e = await failure(p);
    expect(e.status).toBe(502);
    expect(e.code).toBe("unknown");
  });
});
