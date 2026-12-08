import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/** Fixed HKDF salt. Key separation comes from the `info` labels, not the salt. */
const HKDF_SALT = Buffer.from("soundbucket/v1/hkdf-salt");

/** One label per purpose: never reuse a derived key for a second purpose. */
export const KEY_INFO = {
  totpEncryption: "soundbucket/v1/totp-secret-encryption",
  recoveryCodeHmac: "soundbucket/v1/recovery-code-hmac",
  driveCredentials: "soundbucket/v1/drive-credentials",
} as const;

export const MIN_SECRET_KEY_LENGTH = 32;

/** Derive a 32-byte key for one purpose from the configured secret (HKDF-SHA256). */
export function deriveKey(secretKey: string, info: string): Buffer {
  if (secretKey.length < MIN_SECRET_KEY_LENGTH) {
    throw new Error(`secret key must be at least ${MIN_SECRET_KEY_LENGTH} characters`);
  }
  return Buffer.from(hkdfSync("sha256", Buffer.from(secretKey, "utf8"), HKDF_SALT, info, 32));
}

/** Decryption failed: wrong key, tampered or malformed envelope. */
export class DecryptError extends Error {
  constructor(message = "decryption failed (wrong SB_SECRET_KEY, or corrupted data)") {
    super(message);
    this.name = "DecryptError";
  }
}

const ENVELOPE_VERSION = "v1";
const b64 = (b: Buffer) => b.toString("base64url");

/** `v1:<iv>:<tag>:<ciphertext>` (base64url). `aad` binds the ciphertext to a context (e.g. user id). */
export function encryptEnvelope(key: Buffer, plaintext: string, aad?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [ENVELOPE_VERSION, b64(iv), b64(cipher.getAuthTag()), b64(ct)].join(":");
}

export function decryptEnvelope(key: Buffer, envelope: string, aad?: string): string {
  const parts = envelope.split(":");
  if (parts.length !== 4 || parts[0] !== ENVELOPE_VERSION) throw new DecryptError("bad envelope");
  try {
    const [, iv, tag, ct] = parts.map((p) => Buffer.from(p ?? "", "base64url")) as [
      Buffer,
      Buffer,
      Buffer,
      Buffer,
    ];
    if (iv.length !== 12 || tag.length !== 16) throw new DecryptError("bad envelope");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    if (aad !== undefined) decipher.setAAD(Buffer.from(aad, "utf8"));
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch (err) {
    throw err instanceof DecryptError ? err : new DecryptError();
  }
}

/** Random token, base64url (43 chars for 32 bytes). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** SHA-256 hex of a token; only this is ever stored. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Constant-time string equality (lengths are hidden by hashing both sides first). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

/** Constant-time equality of two buffers; false on a length mismatch. */
export function safeEqualBuffers(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export function hmacHex(key: Buffer, message: string): string {
  return createHmac("sha256", key).update(message, "utf8").digest("hex");
}

/** Everything derived from SB_SECRET_KEY, bound once at startup. */
export interface Secrets {
  /** Encrypt a TOTP secret; `aad` should be the owning user id. */
  encrypt(plaintext: string, aad?: string): string;
  /** Throws DecryptError. */
  decrypt(envelope: string, aad?: string): string;
  /** HMAC-SHA256 (hex) of a normalised recovery code. */
  recoveryCodeHmac(normalisedCode: string): string;
  /**
   * Phase 6: seal a Drive credential field under its own key. `aad` is
   * `drive:<credentialId>:<userId>:<field>` (see `driveAad`), so a ciphertext moved to another
   * row, user or field does not open.
   */
  sealCredential(plaintext: string, aad: string): string;
  /** Throws DecryptError. */
  openCredential(envelope: string, aad: string): string;
}

export type DriveSecretField = "client" | "refresh" | "sakey" | "verifier" | "session" | "pending";

/** AAD binding a sealed Drive value to its row, owner and field. */
export const driveAad = (credentialId: string, userId: string, field: DriveSecretField): string =>
  `drive:${credentialId}:${userId}:${field}`;

export type IntegrationSecretField = "secret" | "cookies";

/**
 * AAD binding a sealed integration secret (YouTube cookies, AI provider keys; Stage 2 and 3 of the
 * YouTube and ad-skip spec) to its row and field. Sealed with `Secrets.sealCredential`, the same key
 * as Drive and BYO-S3 (decision: no separate key label).
 */
export const integrationAad = (integrationId: string, field: IntegrationSecretField): string =>
  `integration:${integrationId}:${field}`;

export function createSecrets(secretKey: string): Secrets {
  const encKey = deriveKey(secretKey, KEY_INFO.totpEncryption);
  const recoveryKey = deriveKey(secretKey, KEY_INFO.recoveryCodeHmac);
  const driveKey = deriveKey(secretKey, KEY_INFO.driveCredentials);
  return {
    sealCredential: (p, aad) => encryptEnvelope(driveKey, p, aad),
    openCredential: (e, aad) => decryptEnvelope(driveKey, e, aad),
    encrypt: (p, aad) => encryptEnvelope(encKey, p, aad),
    decrypt: (e, aad) => decryptEnvelope(encKey, e, aad),
    recoveryCodeHmac: (c) => hmacHex(recoveryKey, c),
  };
}
