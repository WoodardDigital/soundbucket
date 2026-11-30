import { createHmac, randomBytes } from "node:crypto";
import { safeEqual } from "./crypto.js";

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_ISSUER = "SoundBucket";
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(data: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** Tolerant of case, spaces, dashes and `=` padding. Throws on invalid characters. */
export function base32Decode(input: string): Buffer {
  const clean = input.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error("invalid base32 character");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 20 random bytes, base32 (32 chars). */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** RFC 4226 HOTP with HMAC-SHA1. */
export function hotp(secret: Uint8Array, counter: number, digits = TOTP_DIGITS): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", secret).update(buf).digest();
  const offset = (h[h.length - 1] ?? 0) & 0x0f;
  const bin =
    (((h[offset] ?? 0) & 0x7f) << 24) |
    ((h[offset + 1] ?? 0) << 16) |
    ((h[offset + 2] ?? 0) << 8) |
    (h[offset + 3] ?? 0);
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export function timeStep(nowMs: number, period = TOTP_PERIOD_SECONDS): number {
  return Math.floor(nowMs / 1000 / period);
}

/** RFC 6238 code for a base32 secret at a time (ms). */
export function totpAt(
  secretBase32: string,
  nowMs: number,
  opts: { digits?: number; period?: number } = {},
): string {
  return hotp(
    base32Decode(secretBase32),
    timeStep(nowMs, opts.period ?? TOTP_PERIOD_SECONDS),
    opts.digits ?? TOTP_DIGITS,
  );
}

export type TotpVerification = { ok: true; step: number } | { ok: false };

/**
 * Accept the code if it matches the current step +-`window` (default 1) AND the matched step is
 * greater than `lastStep` (replay protection). Returns the matched step to be stored.
 */
export function verifyTotp(
  secretBase32: string,
  code: string,
  opts: { nowMs: number; lastStep?: number | null; window?: number },
): TotpVerification {
  const normalised = code.replace(/[\s-]/g, "");
  if (!/^\d{6}$/.test(normalised)) return { ok: false };
  const secret = base32Decode(secretBase32);
  const current = timeStep(opts.nowMs);
  const window = opts.window ?? 1;
  const last = opts.lastStep ?? -1;
  let matched: number | undefined;
  // Check every step with a constant-time compare; do not stop at the first hit.
  for (let step = current - window; step <= current + window; step++) {
    if (safeEqual(hotp(secret, step), normalised) && step > last) {
      if (matched === undefined || step > matched) matched = step;
    }
  }
  return matched === undefined ? { ok: false } : { ok: true, step: matched };
}

/** `otpauth://` provisioning URI (Key Uri Format) for authenticator apps. */
export function otpauthUri(opts: { secret: string; account: string; issuer?: string }): string {
  const issuer = opts.issuer ?? TOTP_ISSUER;
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(opts.account)}`;
  const q = new URLSearchParams({
    secret: opts.secret,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${q.toString()}`;
}
