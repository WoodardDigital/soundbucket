/**
 * Foreground resumable downloader: one file at a time through the server's download proxy, piped to
 * an OPFS `.part` file, resumed with `Range`/`If-Range`. Everything environmental is injected.
 */
import type { DownloadFile } from "./idb";
import { isQuotaError, type WritableLike } from "./opfs";

export const MAX_TRIES = 5;
export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_MAX_MS = 30_000;

/** 1 s, 2 s, 4 s ... capped at 30 s. `attempt` starts at 1. */
export function backoffMs(attempt: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

export type ResumePlan =
  | { action: "complete" }
  | { action: "fresh"; headers: Record<string, string> }
  | { action: "resume"; start: number; headers: Record<string, string> };

/** Decide how to continue given what is already on disk. */
export function planResume(
  partSize: number,
  fileSize: number,
  etag: string | undefined,
): ResumePlan {
  if (partSize > fileSize) return { action: "fresh", headers: {} };
  if (partSize === fileSize && fileSize > 0) return { action: "complete" };
  if (partSize <= 0) return { action: "fresh", headers: {} };
  const headers: Record<string, string> = { Range: `bytes=${partSize}-` };
  if (etag) headers["If-Range"] = etag;
  return { action: "resume", start: partSize, headers };
}

export interface NetworkInfo {
  type?: string;
  saveData?: boolean;
}

export type NetworkGate = "ok" | "wifi" | "savedata";

/** Wi-Fi-only gating (best effort). Unknown connection type is allowed. */
export function networkGate(wifiOnly: boolean, conn: NetworkInfo | undefined): NetworkGate {
  if (!wifiOnly) return "ok";
  if (conn?.saveData) return "savedata";
  if (conn?.type === "cellular") return "wifi";
  return "ok";
}

export class DownloadError extends Error {
  constructor(
    readonly kind:
      | "auth"
      | "forbidden"
      | "gone"
      | "quota"
      | "mismatch"
      | "network"
      | "aborted"
      | "server"
      | "unsupported",
    message: string,
  ) {
    super(message);
    this.name = "DownloadError";
  }
}

export interface FgDeps {
  fetch: typeof fetch;
  partSize(itemId: string, fileId: string): Promise<number>;
  openPart(itemId: string, fileId: string, append: boolean): Promise<{ writable: WritableLike }>;
  finalize(itemId: string, fileId: string): Promise<void>;
  removePart(itemId: string, fileId: string): Promise<void>;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface FgParams {
  itemId: string;
  file: DownloadFile;
  url: string;
  signal?: AbortSignal;
  /** Called with the file's total bytes on disk after each chunk (caller throttles UI updates). */
  onBytes(bytesDone: number): void;
  onEtag?(etag: string): void;
}

/** Download one file to completion (or throw a DownloadError). Returns the final byte count. */
export async function downloadFile(deps: FgDeps, p: FgParams): Promise<number> {
  let tries = 0;
  let etag = p.file.etag;
  for (;;) {
    if (p.signal?.aborted) throw new DownloadError("aborted", "Paused");
    const onDisk = await deps.partSize(p.itemId, p.file.fileId);
    const plan = planResume(onDisk, p.file.size, etag);
    if (plan.action === "complete") {
      await deps.finalize(p.itemId, p.file.fileId);
      return p.file.size;
    }
    try {
      return await attempt(deps, p, plan, (e) => {
        etag = e;
        p.onEtag?.(e);
      });
    } catch (err) {
      if (err instanceof DownloadError) {
        if (err.kind !== "network") throw err;
      } else if (isQuotaError(err)) {
        throw new DownloadError("quota", "Not enough space");
      } else if (err instanceof DOMException && err.name === "AbortError") {
        throw new DownloadError("aborted", "Paused");
      }
      tries++;
      if (tries >= MAX_TRIES) throw new DownloadError("network", "Download failed, tap to retry");
      await deps.sleep(backoffMs(tries), p.signal);
    }
  }
}

async function attempt(
  deps: FgDeps,
  p: FgParams,
  plan: Exclude<ResumePlan, { action: "complete" }>,
  setEtag: (e: string) => void,
): Promise<number> {
  let res: Response;
  try {
    res = await deps.fetch(p.url, {
      method: "GET",
      headers: plan.headers,
      credentials: "same-origin",
      signal: p.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new DownloadError("network", "Can't reach the server");
  }

  if (res.status === 401) throw new DownloadError("auth", "Sign in again to continue");
  if (res.status === 403) throw new DownloadError("forbidden", "Downloads aren't allowed here");
  if (res.status === 404) throw new DownloadError("gone", "This book is no longer on the server");
  if (res.status === 416) {
    // our part file does not fit the object any more: start over
    await deps.removePart(p.itemId, p.file.fileId);
    throw new DownloadError("network", "restart");
  }
  if (res.status === 429 || res.status >= 500) throw new DownloadError("network", "Server busy");
  if (!res.ok || !res.body) throw new DownloadError("server", "Download failed, tap to retry");

  const newEtag = res.headers.get("ETag");
  if (newEtag) setEtag(newEtag);

  let append = false;
  let base = 0;
  if (plan.action === "resume") {
    if (res.status === 206) {
      const m = /^bytes (\d+)-/.exec(res.headers.get("Content-Range") ?? "");
      if (m && Number(m[1]) === plan.start) {
        append = true;
        base = plan.start;
      }
    }
    // 200 (If-Range mismatch or no range support) or a wrong range: restart this file.
  }
  const { writable } = await deps.openPart(p.itemId, p.file.fileId, append);
  let written = base;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writable.write(value as BufferSource);
      written += value.byteLength;
      p.onBytes(written);
    }
    await writable.close();
  } catch (err) {
    try {
      await writable.close();
    } catch {
      // keep what was written so the next attempt resumes
    }
    if (isQuotaError(err)) throw new DownloadError("quota", "Not enough space");
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new DownloadError("network", "Connection lost");
  }

  if (written < p.file.size) throw new DownloadError("network", "Connection lost");
  if (written !== p.file.size) {
    await deps.removePart(p.itemId, p.file.fileId);
    throw new DownloadError("mismatch", "Download failed, tap to retry");
  }
  await deps.finalize(p.itemId, p.file.fileId);
  return written;
}
