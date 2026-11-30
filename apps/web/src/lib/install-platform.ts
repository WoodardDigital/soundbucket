/** Which steps the install help shows first. Pure functions, so they can be tested without a browser. */

export type Platform = "ios" | "android" | "desktop";
export type DesktopBrowser = "chromium" | "safari" | "firefox";

export interface PlatformInput {
  userAgent: string;
  /** navigator.platform, e.g. "MacIntel". iPadOS reports as Mac here. */
  platform?: string;
  maxTouchPoints?: number;
  /** navigator.userAgentData?.platform where available, e.g. "Android". */
  uaDataPlatform?: string;
}

export function detectPlatform(input: PlatformInput): Platform {
  const ua = input.userAgent;
  if (/iPhone|iPod|iPad/.test(ua)) return "ios";
  // iPadOS 13 and later asks for the desktop site, so an iPad looks like a touch Mac.
  if (input.platform === "MacIntel" && (input.maxTouchPoints ?? 0) > 1) return "ios";
  if (/Android/i.test(ua) || input.uaDataPlatform === "Android") return "android";
  return "desktop";
}

/** The desktop browser family, for the install note that fits it. Chrome and Edge share one path. */
export function desktopBrowser(userAgent: string): DesktopBrowser {
  if (/Firefox\//.test(userAgent)) return "firefox";
  if (/Safari\//.test(userAgent) && !/Chrome\/|Chromium\/|Edg\//.test(userAgent)) return "safari";
  return "chromium";
}

interface StandaloneWindow {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: Partial<Navigator & { standalone: boolean }>;
}

/** True when the app is already running from the home screen or dock (not in a browser tab). */
export function isStandalone(win: StandaloneWindow | undefined = globalThis.window): boolean {
  if (!win) return false;
  if (
    typeof win.matchMedia === "function" &&
    win.matchMedia("(display-mode: standalone)").matches
  ) {
    return true;
  }
  // iOS Safari sets navigator.standalone for home-screen web apps.
  return win.navigator?.standalone === true;
}
