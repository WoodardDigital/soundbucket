/**
 * The `next` parameter of the sign-in page. `/oauth/authorize` (a server route) sends a signed-out
 * browser to `/login?next=<path and query>` so the connection can continue after sign-in. Only that
 * one kind of path is honoured; anything else would be an open redirect.
 */

const PREFIX = "/oauth/authorize?";
const MAX_LENGTH = 4096;

/** The path to return to, or null when `raw` is missing or not a same-origin `/oauth/authorize?` path. */
export function safeNext(raw: string | null | undefined): string | null {
  if (!raw || raw.length > MAX_LENGTH) return null;
  if (!raw.startsWith(PREFIX)) return null;
  // Backslashes (`/\evil.com`), control characters and whitespace are read as other characters by some browsers.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
  if (/[\\\u0000- \u007f]/.test(raw)) return null;
  return raw;
}

/** `next` from the address bar, validated. Read from the location so every sign-in step shares it. */
export function nextFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  return safeNext(new URLSearchParams(window.location.search).get("next"));
}

/** Append `next` to an in-app path (`/login/totp`, `/enrol`) so the following step can honour it. */
export function withNext(path: string, next: string | null): string {
  return next ? `${path}?next=${encodeURIComponent(next)}` : path;
}

/**
 * Full page loads. `/oauth/authorize` and the redirect back to the client are not routes of the app,
 * so the SvelteKit router must not handle them. An object so tests can replace `hard`.
 */
export const nav = {
  hard(url: string): void {
    window.location.assign(url);
  },
};
