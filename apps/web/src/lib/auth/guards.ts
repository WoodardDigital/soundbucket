import type { SessionStatus } from "./session.svelte";

const PUBLIC_EXACT = new Set(["/login", "/login/totp", "/setup"]);
/**
 * Pages that load no data, so anyone may open them, signed in or not. Unlike PUBLIC_EXACT, a
 * signed-in user is not sent away from them.
 */
const OPEN_EXACT = new Set(["/library/install"]);

export function isPublicRoute(path: string): boolean {
  return (
    PUBLIC_EXACT.has(path) ||
    path === "/invite" ||
    path.startsWith("/invite/") ||
    path.startsWith("/reset/")
  );
}

export function isOpenRoute(path: string): boolean {
  return OPEN_EXACT.has(path);
}

/**
 * Routes that show the tab bar, mini player and offline banner. An open route shows them only
 * when signed in: a signed-out visitor sees the page alone, like the login screens.
 */
export function hasChrome(path: string, signedIn = true): boolean {
  if (isOpenRoute(path)) return signedIn;
  return (
    !isPublicRoute(path) &&
    path !== "/enrol" &&
    path !== "/setup/library" &&
    path !== "/connect/authorize"
  );
}

/** An admin with no libraries still has to create the first one (first-run flow). */
export function needsFirstLibrary(
  me: {
    isAdmin: boolean;
    libraries: readonly unknown[];
    hiddenLibraries?: readonly unknown[];
  } | null,
): boolean {
  return !!me && me.isAdmin && me.libraries.length === 0 && (me.hiddenLibraries ?? []).length === 0;
}

/** Where the Enrol page goes when it finishes. */
export function afterEnrolPath(me: Parameters<typeof needsFirstLibrary>[0]): string {
  return needsFirstLibrary(me) ? "/setup/library" : "/";
}

/**
 * Where to send the user, or null to stay. `setupRequired` is only consulted for signed-out users.
 * A restricted session (must finish 2FA enrolment) may only see /enrol.
 */
export function guardRedirect(
  path: string,
  status: SessionStatus,
  setupRequired: boolean | null,
): string | null {
  if (status === "restricted") return path === "/enrol" ? null : "/enrol";
  if (isOpenRoute(path)) return null;
  if (status === "signed-in" || status === "offline") {
    return isPublicRoute(path) ? "/" : null;
  }
  // signed out (or unknown)
  if (isPublicRoute(path)) {
    if (path === "/setup" && setupRequired === false) return "/login";
    return null;
  }
  return setupRequired ? "/setup" : "/login";
}
