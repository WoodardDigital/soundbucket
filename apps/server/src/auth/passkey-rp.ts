import { isIP } from "node:net";

export type PasskeyMode = "auto" | "off";

export type PasskeyUnavailableReason =
  | "off"
  | "no_public_url"
  | "public_url_not_https"
  | "public_url_is_ip";

/** Where passkeys work, decided once at start-up from `SB_PUBLIC_URL` (never from request headers). */
export type PasskeyRp =
  | { available: true; rpId: string; rpName: "SoundBucket"; webOrigin: string; origins: string[] }
  | { available: false; reason: PasskeyUnavailableReason };

/**
 * The WebAuthn origin an Android app signs with: `android:apk-key-hash:` and the base64url (no
 * padding) of the 32 bytes of its signing certificate's SHA-256 fingerprint (`AA:BB:...`).
 */
export function androidOrigin(fingerprint: string): string {
  const bytes = Buffer.from(fingerprint.replace(/:/g, ""), "hex");
  return `android:apk-key-hash:${bytes.toString("base64url")}`;
}

/**
 * The relying party for passkeys. The id is the lower-case host name of the public URL (port and
 * path play no part); the accepted origins are the public origin plus one Android origin per
 * configured app fingerprint. Unavailable when switched off, without a public URL, on plain http
 * (except `http://localhost`) or on an IP address (an RP id must be a domain name).
 */
export function resolvePasskeyRp(
  publicUrl: string | undefined,
  androidFingerprints: readonly string[],
  mode: PasskeyMode,
): PasskeyRp {
  if (mode === "off") return { available: false, reason: "off" };
  if (!publicUrl) return { available: false, reason: "no_public_url" };
  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch {
    return { available: false, reason: "no_public_url" };
  }
  const host = url.hostname.toLowerCase();
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && host === "localhost")) {
    return { available: false, reason: "public_url_not_https" };
  }
  if (isIP(bare) !== 0) return { available: false, reason: "public_url_is_ip" };
  if (!host) return { available: false, reason: "no_public_url" };
  const webOrigin = url.origin;
  return {
    available: true,
    rpId: host,
    rpName: "SoundBucket",
    webOrigin,
    origins: [webOrigin, ...androidFingerprints.map(androidOrigin)],
  };
}
