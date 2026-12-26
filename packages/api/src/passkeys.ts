/**
 * Passkeys (WebAuthn): sign-in without a password, and a way to confirm sensitive actions. Every
 * passkey is registered and used with user verification (PIN, fingerprint, face or screen lock).
 * The ceremony option objects (`publicKey`) are the standard WebAuthn JSON shapes; the response
 * schemas here are deliberately loose (sizes and the fields every response has) and the server's
 * WebAuthn library checks the rest.
 */
import { z } from "zod";

/** Most passkeys one account may hold. */
export const PASSKEY_MAX = 10;

/**
 * Why passkeys are off on this server (`null` when they are available, and for non-admins).
 * - `off`: `SB_PASSKEYS=off`.
 * - `no_public_url`: no public address configured.
 * - `public_url_not_https`: `SB_PUBLIC_URL` is plain http (only `http://localhost` is allowed).
 * - `public_url_is_ip`: `SB_PUBLIC_URL` is an IP address; passkeys need a domain name.
 */
export const PasskeyUnavailableReason = z.enum([
  "off",
  "no_public_url",
  "public_url_not_https",
  "public_url_is_ip",
]);
export type PasskeyUnavailableReason = z.infer<typeof PasskeyUnavailableReason>;

/** `GET /api/version` → `passkeys` (public). Absent on older servers: treat as unavailable. */
export const VersionPasskeys = z.object({
  available: z.boolean(),
  /** The relying-party id (the public host name) passkeys are made for; null when unavailable. */
  rpId: z.string().nullable(),
});
export type VersionPasskeys = z.infer<typeof VersionPasskeys>;

/** `GET /api/version`. */
export const VersionResponse = z.object({
  version: z.string(),
  passkeys: VersionPasskeys.optional(),
});
export type VersionResponse = z.infer<typeof VersionResponse>;

/** `GET /api/me` → `passkeys`. Absent on older servers: treat as unavailable. */
export const MePasskeys = z.object({
  available: z.boolean(),
  rpId: z.string().nullable(),
  /** The only web origin where passkeys work (`SB_PUBLIC_URL`'s origin); null when unavailable. */
  origin: z.string().nullable(),
  /** Why passkeys are off; sent to admins only, `null` for everyone else and when available. */
  reason: PasskeyUnavailableReason.nullable(),
  /** This user's passkeys that work at this address. */
  count: z.number().int(),
  max: z.number().int(),
});
export type MePasskeys = z.infer<typeof MePasskeys>;

export const PasskeyDeviceType = z.enum(["single_device", "multi_device"]);
export type PasskeyDeviceType = z.infer<typeof PasskeyDeviceType>;

/** One passkey as its owner (or an admin) sees it. Never carries the credential id or key. */
export const PasskeyView = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
  /** Backed up / synced by the provider (iCloud Keychain, Google Password Manager, 1Password...). */
  synced: z.boolean(),
  deviceType: PasskeyDeviceType,
  /** Transport hints: "internal", "hybrid", "usb", "nfc", "ble", ... */
  transports: z.array(z.string()),
  /** Made for the current host name; false rows cannot sign in here and can only be removed. */
  usable: z.boolean(),
  /** The host name the passkey was made for. */
  rpId: z.string(),
});
export type PasskeyView = z.infer<typeof PasskeyView>;

/** Each binary field of a WebAuthn response, base64url: at most 16 KiB. */
const b64 = z.string().max(16_384);
const credentialId = z.string().min(1).max(2048);
/** Unknown fields inside `response` are passed through, within size limits. */
const extraResponseField = z.union([
  b64,
  z.number(),
  z.null(),
  z.array(z.string().max(64)).max(16),
]);
const responseCommon = {
  id: credentialId,
  rawId: credentialId,
  type: z.literal("public-key"),
  authenticatorAttachment: z.string().max(32).nullable().optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()).optional(),
};

/** A WebAuthn assertion (`navigator.credentials.get`) as JSON. */
export const AuthenticationResponseJSON = z.looseObject({
  ...responseCommon,
  response: z
    .object({
      clientDataJSON: b64,
      authenticatorData: b64,
      signature: b64,
      userHandle: b64.nullable().optional(),
    })
    .catchall(extraResponseField),
});
export type AuthenticationResponseJSON = z.infer<typeof AuthenticationResponseJSON>;

/** A WebAuthn attestation (`navigator.credentials.create`) as JSON. */
export const RegistrationResponseJSON = z.looseObject({
  ...responseCommon,
  response: z
    .object({
      clientDataJSON: b64,
      attestationObject: b64,
      transports: z.array(z.string().max(32)).max(16).optional(),
    })
    .catchall(extraResponseField),
});
export type RegistrationResponseJSON = z.infer<typeof RegistrationResponseJSON>;

/** A fresh passkey assertion standing in for the password (and two-factor code) of a step-up. */
export const PasskeyProof = z.object({
  /** From `POST /api/me/passkeys/step-up`; single use, tied to the calling session. */
  ceremony: z.string().min(1).max(256),
  response: AuthenticationResponseJSON,
});
export type PasskeyProof = z.infer<typeof PasskeyProof>;

/**
 * Answer of every options endpoint. Pass `publicKey` to WebAuthn (after turning its base64url
 * fields into bytes) or unchanged to Android's Credential Manager; send `ceremony` back with the
 * result. A ceremony lives 5 minutes and can be used once.
 */
export const PasskeyOptionsResponse = z.object({
  ceremony: z.string(),
  publicKey: z.record(z.string(), z.unknown()),
});
export type PasskeyOptionsResponse = z.infer<typeof PasskeyOptionsResponse>;

/** `POST /api/auth/passkey/verify` (public). The answer is the same as a password sign-in's. */
export const PasskeyLoginBody = z.object({
  ceremony: z.string().min(1).max(256),
  response: AuthenticationResponseJSON,
  client: z.enum(["web", "device"]).default("web"),
  deviceName: z.string().trim().min(1).max(100).optional(),
});
export type PasskeyLoginBody = z.input<typeof PasskeyLoginBody>;

const hasControlChar = (s: string): boolean =>
  [...s].some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
  });

/** A passkey's name: trimmed, 1 to 64 characters, no control characters. */
export const PasskeyName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((s) => !hasControlChar(s), { message: "must not contain control characters" });

/** `POST /api/me/passkeys`. `name` defaults to "Passkey". */
export const PasskeyRegisterBody = z.object({
  ceremony: z.string().min(1).max(256),
  response: RegistrationResponseJSON,
  name: PasskeyName.optional(),
});
export type PasskeyRegisterBody = z.infer<typeof PasskeyRegisterBody>;

/** `PATCH /api/me/passkeys/:id`. */
export const PasskeyRenameBody = z.object({ name: PasskeyName });
export type PasskeyRenameBody = z.infer<typeof PasskeyRenameBody>;

/** `POST /api/me/passkeys` (201) and `PATCH /api/me/passkeys/:id`. */
export const PasskeyResponse = z.object({ passkey: PasskeyView });
export type PasskeyResponse = z.infer<typeof PasskeyResponse>;

/** `GET /api/me/passkeys`: newest first, unusable (other host) rows included. */
export const PasskeysListResponse = z.object({
  passkeys: z.array(PasskeyView),
  max: z.number().int(),
});
export type PasskeysListResponse = z.infer<typeof PasskeysListResponse>;

/** `GET /api/admin/users/:id/passkeys`. */
export const AdminPasskeysResponse = z.object({ passkeys: z.array(PasskeyView) });
export type AdminPasskeysResponse = z.infer<typeof AdminPasskeysResponse>;

/** `DELETE /api/admin/users/:id/passkeys`. */
export const AdminPasskeysRemoved = z.object({ removed: z.number().int() });
export type AdminPasskeysRemoved = z.infer<typeof AdminPasskeysRemoved>;

/**
 * Error codes of the passkey endpoints.
 * - `passkeys_unavailable` (404): passkeys are off on this server (`details.reason` for admins).
 * - `invalid_challenge` (401): sign-in ceremony unknown, expired or already used: fetch new options.
 * - `invalid_credentials` (401): any failed passkey sign-in (same answer as a wrong password).
 * - `invalid_passkey` (403): a passkey step-up proof failed (wrong, reused or expired ceremony too).
 * - `no_passkeys` (409): step-up options asked for by a user without a usable passkey.
 * - `passkey_limit` (409): already `PASSKEY_MAX` passkeys.
 * - `passkey_exists` (409): this credential is already registered (to this or another account).
 * - `passkey_verification_failed` (400): the registration response did not verify (for example
 *   an authenticator that cannot verify the user).
 * - `passkey_not_found` (404): no such passkey of this user.
 */
export const PasskeyErrorCode = z.enum([
  "passkeys_unavailable",
  "invalid_challenge",
  "invalid_credentials",
  "invalid_passkey",
  "no_passkeys",
  "passkey_limit",
  "passkey_exists",
  "passkey_verification_failed",
  "passkey_not_found",
]);
export type PasskeyErrorCode = z.infer<typeof PasskeyErrorCode>;

/** Audit actions of passkeys (in addition to `login.ok` / `login.fail` with `method: "passkey"`). */
export const PasskeyAuditAction = z.enum([
  "passkey.add",
  "passkey.rename",
  "passkey.remove",
  "passkey.counter_regression",
]);
export type PasskeyAuditAction = z.infer<typeof PasskeyAuditAction>;
