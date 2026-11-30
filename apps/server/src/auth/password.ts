import { argon2, randomBytes } from "node:crypto";
import { safeEqualBuffers } from "./crypto.js";

/** OWASP baseline for argon2id. */
export const ARGON2_PARAMS = { memoryKiB: 19456, passes: 2, parallelism: 1 } as const;
const TAG_LENGTH = 32;
const SALT_LENGTH = 16;
const VERSION = 19;

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

export interface Argon2Phc {
  memoryKiB: number;
  passes: number;
  parallelism: number;
  salt: Buffer;
  hash: Buffer;
}

function run(
  message: string,
  salt: Buffer,
  p: { memoryKiB: number; passes: number; parallelism: number },
  tagLength: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2(
      "argon2id",
      {
        message: Buffer.from(message, "utf8"),
        nonce: salt,
        parallelism: p.parallelism,
        tagLength,
        memory: p.memoryKiB,
        passes: p.passes,
      },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

/** Hash a password into a PHC string (`$argon2id$v=19$m=..,t=..,p=..$salt$hash`). Async, off-loop. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const tag = await run(password, salt, ARGON2_PARAMS, TAG_LENGTH);
  return encodePhc({ ...ARGON2_PARAMS, salt, hash: tag });
}

export function encodePhc(p: Argon2Phc): string {
  const b = (x: Buffer) => x.toString("base64").replace(/=+$/, "");
  return `$argon2id$v=${VERSION}$m=${p.memoryKiB},t=${p.passes},p=${p.parallelism}$${b(p.salt)}$${b(p.hash)}`;
}

/** Parse a PHC argon2id string; null if malformed or another algorithm. */
export function parsePhc(phc: string): Argon2Phc | null {
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(
    phc,
  );
  if (!m) return null;
  const [memoryKiB, passes, parallelism] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const salt = Buffer.from(m[4] ?? "", "base64");
  const hash = Buffer.from(m[5] ?? "", "base64");
  // Bound what a stored string may demand, so a corrupted row cannot make us allocate gigabytes.
  if (
    memoryKiB < 8 ||
    memoryKiB > 1_048_576 ||
    passes < 1 ||
    passes > 20 ||
    parallelism < 1 ||
    parallelism > 16 ||
    memoryKiB < 8 * parallelism ||
    salt.length < 8 ||
    hash.length < 16
  ) {
    return null;
  }
  return { memoryKiB, passes, parallelism, salt, hash };
}

/** True if the stored hash uses weaker parameters than the current baseline (rehash on login). */
export function needsRehash(phc: string): boolean {
  const p = parsePhc(phc);
  if (!p) return true;
  return (
    p.memoryKiB < ARGON2_PARAMS.memoryKiB ||
    p.passes < ARGON2_PARAMS.passes ||
    p.parallelism !== ARGON2_PARAMS.parallelism
  );
}

export async function verifyPassword(password: string, phc: string): Promise<boolean> {
  const p = parsePhc(phc);
  if (!p) return false;
  const tag = await run(password, p.salt, p, p.hash.length);
  return safeEqualBuffers(tag, p.hash);
}

/**
 * Fixed valid hash (of a random, discarded password) with the current parameters. Verifying
 * against it for unknown/disabled users makes their timing match a real verification.
 */
export const DUMMY_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$ZHVtbXktc2FsdC0wMDAwMA$PmpAQMiBeYeTx+9nHNDgzudjSy5VCfuiz+B2XbUbGhY";

/** Run a full argon2 verification that always fails. */
export async function verifyDummy(password: string): Promise<false> {
  await verifyPassword(password, DUMMY_HASH);
  return false;
}

/** Null if acceptable, otherwise a message suitable for the API. */
export function validatePassword(password: string, username?: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `password must be at least ${PASSWORD_MIN_LENGTH} characters`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `password must be at most ${PASSWORD_MAX_LENGTH} characters`;
  }
  if (username && password.toLowerCase() === username.trim().toLowerCase()) {
    return "password must not be the same as the username";
  }
  return null;
}
