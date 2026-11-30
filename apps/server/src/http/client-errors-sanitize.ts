import type { ClientErrorReport } from "@soundbucket/api";

/**
 * Scrub a client error report before it is logged. Reports come from the app, but their text
 * (an error message, a stack, a context value) can carry a presigned S3 URL, a token or a header
 * value, and logs live in Loki for months. Pure.
 */

// Control characters other than \n (kept in stacks). \t, \r and the C1 range become a space.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_KEEP_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]+/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f]+/g;

const AMZ_PARAM = /(X-Amz-[A-Za-z-]+)=[^\s&"'<>]*/gi;
const BEARER = /\bBearer\s+\S+/gi;
// A query string or fragment glued to something (a URL, a path): `?` or `#` after a non-space.
// "Issue #5" and "What? No" are left alone.
const QUERY_OR_FRAGMENT = /(?<=\S)[?#][^\s"'<>)\]]+/g;

/** Redact secrets and drop query strings and fragments from free text. */
export function scrubText(text: string): string {
  // Order matters: Bearer first (its replacement must not sit inside a query we then cut), the
  // query/fragment cut next, and X-Amz parameters last for remnants that lost their `?`.
  return text
    .replace(BEARER, "Bearer [redacted]")
    .replace(QUERY_OR_FRAGMENT, "?…")
    .replace(AMZ_PARAM, "$1=[redacted]");
}

const oneLine = (s: string) => s.replace(CONTROL_ALL, " ");

/** Path only: no scheme, host, query or fragment. */
export function pathOnly(page: string): string {
  let p = oneLine(page).trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) {
    try {
      p = new URL(p).pathname;
    } catch {
      // keep the text; the cut below still removes the query and fragment
    }
  }
  return p.split(/[?#]/, 1)[0] ?? "";
}

export type SanitizedClientError = Pick<
  ClientErrorReport,
  "kind" | "message" | "stack" | "page" | "appVersion" | "context"
>;

export function sanitizeClientError(report: ClientErrorReport): SanitizedClientError {
  const out: SanitizedClientError = {
    kind: report.kind,
    message: scrubText(oneLine(report.message)),
    page: pathOnly(report.page),
    appVersion: oneLine(report.appVersion),
  };
  if (report.stack !== undefined) {
    out.stack = scrubText(report.stack.replace(CONTROL_KEEP_NEWLINE, " "));
  }
  if (report.context) {
    const context: Record<string, string | number | boolean | null> = {};
    for (const [k, v] of Object.entries(report.context)) {
      context[oneLine(k)] = typeof v === "string" ? scrubText(oneLine(v)) : v;
    }
    out.context = context;
  }
  return out;
}
