/**
 * The session cookie. Over https it is `__Host-sb_session`: browsers refuse a `Domain` attribute
 * on that prefix, so another service under the same parent domain cannot plant a cookie that
 * shadows it. The prefix requires `Secure`, so plain-http setups (dev, tests) keep `sb_session`.
 *
 * Migration: only the current name is ever set, both names are accepted (the prefixed one wins),
 * and the legacy name is cleared on login, logout and the next sliding refresh. Once every web
 * session has been refreshed (the idle period, SB_SESSION_IDLE_DAYS), reading the legacy name over
 * https can be dropped.
 */
export const SESSION_COOKIE = "__Host-sb_session";
export const LEGACY_SESSION_COOKIE = "sb_session";

/** The name this server sets: the prefixed one only when the cookie can be `Secure`. */
export const sessionCookieName = (secure: boolean) =>
  secure ? SESSION_COOKIE : LEGACY_SESSION_COOKIE;

/** Value of cookie `name` from a Cookie header, or undefined. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    let v = part.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1);
    return v;
  }
  return undefined;
}

/** The session token from a Cookie header: the prefixed name first, then the legacy one. */
export function readSessionCookie(
  header: string | undefined,
): { token: string; name: string } | undefined {
  for (const name of [SESSION_COOKIE, LEGACY_SESSION_COOKIE]) {
    const token = readCookie(header, name);
    if (token) return { token, name };
  }
  return undefined;
}

const attrs = (secure: boolean) => [
  "Path=/",
  "HttpOnly",
  "SameSite=Lax",
  ...(secure ? ["Secure"] : []),
];

const clearOne = (name: string, secure: boolean) =>
  [`${name}=`, "Max-Age=0", "Expires=Thu, 01 Jan 1970 00:00:00 GMT", ...attrs(secure)].join("; ");

/** Session cookie. Tokens are base64url, so no encoding is needed. */
export function sessionCookie(token: string, maxAgeSec: number, secure: boolean): string {
  return [
    `${sessionCookieName(secure)}=${token}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
    ...attrs(secure),
  ].join("; ");
}

/** `Set-Cookie` values for a session: the current name, plus clearing the legacy name over https. */
export function sessionCookies(token: string, maxAgeSec: number, secure: boolean): string[] {
  const out = [sessionCookie(token, maxAgeSec, secure)];
  if (secure) out.push(clearOne(LEGACY_SESSION_COOKIE, secure));
  return out;
}

/** `Set-Cookie` values that sign the browser out: both names over https, the legacy one over http. */
export function clearSessionCookies(secure: boolean): string[] {
  // A `__Host-` cookie can only be touched with `Secure`; over http there is none to clear.
  return secure
    ? [clearOne(SESSION_COOKIE, secure), clearOne(LEGACY_SESSION_COOKIE, secure)]
    : [clearOne(LEGACY_SESSION_COOKIE, secure)];
}
