/**
 * Passkeys on the screens that offer them: whether to show them at all, and a "prepared ceremony"
 * that fetches the server's options and the WebAuthn module ahead of the tap. Safari wants
 * `navigator.credentials.get/create` to start inside the tap, so the network work has to be done
 * before it. The WebAuthn code itself (`webauthn.ts`) is loaded with `import()` on first use.
 *
 * A ceremony lives 5 minutes on the server and is spent by any attempt the server sees, failed or
 * not, so a prepared one is used once and replaced after every try, and refetched when older than
 * 4 minutes.
 */
import type {
  MePasskeys,
  PasskeyOptionsResponse,
  PasskeyProof,
  VersionPasskeys,
} from "@soundbucket/api";
import { ApiError } from "$lib/api/client";
import { errorMessage } from "$lib/api/messages";

export type PasskeySupport = "server_off" | "browser" | "wrong_host" | "ok";

/** A secure page in a browser with WebAuthn. */
export function browserHasPasskeys(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext === true &&
    typeof window.PublicKeyCredential === "function" &&
    !!navigator.credentials
  );
}

/**
 * What a screen can do with passkeys, from `passkeys` of `/api/version` or `/api/me` (absent on
 * older servers): `server_off`, `browser` (no WebAuthn here), `wrong_host` (this page is not the
 * host passkeys are made for) or `ok`.
 */
export function passkeySupport(
  info: Pick<VersionPasskeys | MePasskeys, "available" | "rpId"> | null | undefined,
): PasskeySupport {
  if (!info?.available || !info.rpId) return "server_off";
  if (!browserHasPasskeys()) return "browser";
  if (location.hostname.toLowerCase() !== info.rpId.toLowerCase()) return "wrong_host";
  return "ok";
}

export type WebAuthn = typeof import("./webauthn");
export const loadWebAuthn = (): Promise<WebAuthn> => import("./webauthn");

export interface Prepared {
  w: WebAuthn;
  ceremony: string;
  publicKey: Record<string, unknown>;
}

const STALE_MS = 4 * 60_000;

/** Options fetched ahead of the tap; `take()` hands them out once. */
export class PreparedCeremony {
  #fetch: () => Promise<PasskeyOptionsResponse>;
  #ready: Promise<Prepared> | null = null;
  #at = 0;

  constructor(fetch: () => Promise<PasskeyOptionsResponse>) {
    this.#fetch = fetch;
  }

  #start(): Promise<Prepared> {
    const p = Promise.all([loadWebAuthn(), this.#fetch()]).then(([w, o]) => ({
      w,
      ceremony: o.ceremony,
      publicKey: o.publicKey,
    }));
    p.catch(() => undefined); // reported when taken
    return p;
  }

  /** Fetch now, so the next `take()` can start WebAuthn without waiting. */
  arm(): void {
    this.#ready = this.#start();
    this.#at = Date.now();
  }

  /** The prepared options (or fresh ones when none are ready or they are getting old). */
  take(): Promise<Prepared> {
    const fresh = this.#ready && Date.now() - this.#at < STALE_MS;
    const p = fresh && this.#ready ? this.#ready : this.#start();
    this.#ready = null;
    return p;
  }

  /** Drop what is prepared (the dialog closed). */
  clear(): void {
    this.#ready = null;
  }
}

/** Run a step-up assertion with prepared options: the proof to send with the action. */
export async function proofFrom(c: PreparedCeremony): Promise<PasskeyProof> {
  const p = await c.take();
  const response = await p.w.getPasskey(p.publicKey);
  return { ceremony: p.ceremony, response };
}

/** How a WebAuthn call failed in the browser. */
export type PasskeyFailure = "cancelled" | "exists" | "other";

export function passkeyFailure(err: unknown): PasskeyFailure {
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "NotAllowedError" || name === "AbortError") return "cancelled";
  if (name === "InvalidStateError") return "exists";
  return "other";
}

export const CANT_USE_TEXT =
  "That device or key can't be used. It must be able to check a PIN, fingerprint or face.";

const EXISTS_TEXT = "This device or key already has a passkey for your account.";

/** Passkey error codes as sentences. Kept here, not in `messages.ts`, which is in the startup bundle. */
const CODE_TEXT: Record<string, string> = {
  invalid_credentials:
    "That passkey isn't set up for this server. Sign in with your password, then add it in Account & security.",
  invalid_challenge: "That took too long. Try again.",
  invalid_passkey: "That passkey didn't work. Try again.",
  passkeys_unavailable: "Passkeys aren't available on this server.",
  no_passkeys: "You have no passkey that works here. Use your password.",
  passkey_limit: "You have 10 passkeys, the most allowed.",
  passkey_exists: EXISTS_TEXT,
  passkey_verification_failed: CANT_USE_TEXT,
  passkey_not_found: "That passkey is already gone.",
};

/** A server error from a passkey call as a sentence (rate limits, offline and the rest as usual). */
export function passkeyErrorText(err: unknown): string {
  if (err instanceof ApiError && err.kind === "http" && err.status !== 429 && err.status < 500) {
    const t = CODE_TEXT[err.code];
    if (t) return t;
  }
  return errorMessage(err);
}

/**
 * Text for a failed passkey step, or null when the person cancelled (nothing to say: the button
 * just goes back to idle). `register` is the "Add a passkey" flow.
 */
export function passkeyText(err: unknown, kind: "use" | "register" = "use"): string | null {
  if (err instanceof ApiError) return passkeyErrorText(err);
  switch (passkeyFailure(err)) {
    case "cancelled":
      return null;
    case "exists":
      return EXISTS_TEXT;
  }
  return kind === "register"
    ? CANT_USE_TEXT
    : "That passkey couldn't be used. Try again, or use your password.";
}

/** A first name for a new passkey, from what the browser says about the authenticator. */
export function suggestedName(r: {
  authenticatorAttachment?: string | null;
  response: { transports?: string[] };
}): string {
  if (r.authenticatorAttachment === "platform") return "This device";
  const hw = (r.response.transports ?? []).some((t) => t === "usb" || t === "nfc" || t === "ble");
  if (r.authenticatorAttachment === "cross-platform" && hw) return "Security key";
  return "Passkey";
}

/**
 * How many passkeys can still sign in after a password change or reset, two-factor change or
 * sign-out-everywhere. The server adds the count to those answers; older ones leave it out, and then
 * the count already on `/api/me` is used (null on a screen that has neither).
 */
export function passkeysLeft(
  res: unknown,
  me?: Pick<MePasskeys, "available" | "count"> | null,
): number | null {
  const n = (res as { passkeysRemaining?: unknown } | null)?.passkeysRemaining;
  if (typeof n === "number" && Number.isFinite(n)) return Math.max(0, Math.floor(n));
  return me?.available ? (me.count ?? null) : null;
}
