/**
 * A short, coarse device label for log lines ("Android Chrome 130", "iPhone Safari 26"). Pure and
 * best effort. The raw User-Agent is never logged: it is far more identifying than the label.
 */

const MAX_LABEL = 40;

const OS_RULES: [RegExp, string][] = [
  [/\biPhone\b/, "iPhone"],
  [/\biPad\b/, "iPad"],
  [/\bAndroid\b/, "Android"],
  [/\bCrOS\b/, "ChromeOS"],
  [/\bWindows\b/, "Windows"],
  [/\bMac OS X\b|\bMacintosh\b/, "macOS"],
  [/\bLinux\b|\bX11\b/, "Linux"],
];

// Order matters: Chromium forks also say "Chrome", and everything says "Safari".
const BROWSER_RULES: [RegExp, string][] = [
  [/\b(?:Edg|EdgA|EdgiOS)\/(\d+)/, "Edge"],
  [/\bOPR\/(\d+)/, "Opera"],
  [/\bSamsungBrowser\/(\d+)/, "Samsung Internet"],
  [/\b(?:Firefox|FxiOS)\/(\d+)/, "Firefox"],
  [/\b(?:Chrome|CriOS)\/(\d+)/, "Chrome"],
  [/\bVersion\/(\d+)[\s\S]*\bSafari\//, "Safari"],
];

export function deviceLabel(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? "").slice(0, 512);
  if (!ua.trim()) return "unknown";

  const os = OS_RULES.find(([re]) => re.test(ua))?.[1];

  let browser: string | undefined;
  for (const [re, name] of BROWSER_RULES) {
    const m = re.exec(ua);
    if (m) {
      browser = `${name} ${m[1]}`;
      break;
    }
  }
  if (!browser && /\bAndroid\b[^)]*; wv\)|\bAppleWebKit\b/.test(ua)) browser = "WebView";
  if (!browser) {
    // Not a browser we know (curl, a script, a native client): its product name and major version.
    const m = /^([A-Za-z][A-Za-z0-9._-]{0,19})(?:\/(\d+))?/.exec(ua.trim());
    if (m) browser = m[2] ? `${m[1]} ${m[2]}` : m[1];
  }

  const label = [os, browser].filter(Boolean).join(" ");
  return label ? label.slice(0, MAX_LABEL) : "unknown";
}
