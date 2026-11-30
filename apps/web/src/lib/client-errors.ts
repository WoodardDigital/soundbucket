/**
 * Report an app-side failure to the server log (`POST /api/client-errors`). Fire and forget: it
 * never throws, never blocks the caller, swallows every failure of its own and never reports it.
 * Only error text, a stack, the page path, the app version and a small context leave the device
 * (see "Privacy" in docs/SETUP.md); the server redacts query strings and tokens again.
 */
import type { ClientErrorReport } from "@soundbucket/api";
import { version } from "$app/env";

export type ClientErrorKind = ClientErrorReport["kind"];
export type ClientErrorContext = Record<string, string | number | boolean | null>;

export const DEDUPE_MS = 60_000;
export const MAX_REPORTS_PER_PAGE_LOAD = 25;

const MAX_MESSAGE = 500;
const MAX_STACK = 4000;
const MAX_CONTEXT_KEYS = 12;
const MAX_KEY = 40;
const MAX_VALUE = 200;

/** kind + message -> when it was last sent. */
const lastSent = new Map<string, number>();
let sentCount = 0;
let reporting = false;

/** Test hook: forget the dedupe table and the per-page-load count. */
export function resetClientErrors(): void {
  lastSent.clear();
  sentCount = 0;
  reporting = false;
}

const isErrorLike = (err: unknown): err is { name: string; message: string; stack?: unknown } =>
  err instanceof Error || (typeof DOMException !== "undefined" && err instanceof DOMException);

/** `Name: message` for an Error or DOMException, `String(err)` for anything else. */
export function describeError(err: unknown): { message: string; stack?: string } {
  let message: string;
  let stack: string | undefined;
  try {
    if (isErrorLike(err)) {
      message = `${err.name}: ${err.message}`;
      if (typeof err.stack === "string" && err.stack) stack = err.stack.slice(0, MAX_STACK);
    } else {
      message = String(err);
    }
  } catch {
    message = "unprintable error";
  }
  message = message.slice(0, MAX_MESSAGE) || "unknown error";
  return stack === undefined ? { message } : { message, stack };
}

/** Fit a context into what the server accepts (12 keys, key <= 40, string <= 200). */
function fitContext(context: ClientErrorContext | undefined): ClientErrorContext | undefined {
  if (!context) return undefined;
  const out: ClientErrorContext = {};
  for (const [k, v] of Object.entries(context).slice(0, MAX_CONTEXT_KEYS)) {
    out[k.slice(0, MAX_KEY)] = typeof v === "string" ? v.slice(0, MAX_VALUE) : v;
  }
  return out;
}

export function buildReport(
  kind: ClientErrorKind,
  err: unknown,
  context?: ClientErrorContext,
): ClientErrorReport {
  const { message, stack } = describeError(err);
  const ctx = fitContext(context);
  return {
    kind,
    message,
    ...(stack ? { stack } : {}),
    page: location.pathname.slice(0, 300),
    appVersion: String(version).slice(0, 64),
    ...(ctx ? { context: ctx } : {}),
  };
}

export function reportClientError(
  kind: ClientErrorKind,
  err: unknown,
  context?: ClientErrorContext,
): void {
  if (reporting) return;
  reporting = true;
  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (sentCount >= MAX_REPORTS_PER_PAGE_LOAD) return;
    const report = buildReport(kind, err, context);
    const key = `${kind}\u0000${report.message}`;
    const now = Date.now();
    const last = lastSent.get(key);
    if (last !== undefined && now - last < DEDUPE_MS) return;
    if (lastSent.size >= 100) {
      for (const [k, t] of lastSent) if (now - t >= DEDUPE_MS) lastSent.delete(k);
    }
    lastSent.set(key, now);
    sentCount++;
    // Nothing is awaited: a failed report is dropped, and its rejection is handled here so the
    // global unhandledrejection listener can never see (and re-report) it.
    Promise.resolve(
      fetch("/api/client-errors", {
        method: "POST",
        keepalive: true,
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-SoundBucket-Client": "web" },
        body: JSON.stringify(report),
      }),
    ).catch(() => undefined);
  } catch {
    // never throw into the caller
  } finally {
    reporting = false;
  }
}

/** Errors that are not ours: another origin's script (extensions, injected code) or the benign RO loop. */
export function shouldIgnoreWindowError(e: {
  filename?: string;
  message?: string;
  stack?: unknown;
}): boolean {
  const message = e.message ?? "";
  if (message.startsWith("ResizeObserver loop")) return true;
  if (typeof e.stack === "string" && /-extension:\/\//.test(e.stack)) return true;
  if (e.filename) {
    try {
      if (new URL(e.filename, location.href).origin !== location.origin) return true;
    } catch {
      return true;
    }
  }
  return false;
}
