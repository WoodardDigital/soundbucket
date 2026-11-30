import { randomInt } from "node:crypto";

/** 30 symbols: digits 2-9 and lowercase letters without i, l, o, u (no look-alikes). */
export const RECOVERY_ALPHABET = "23456789abcdefghjkmnpqrstvwxyz";
export const RECOVERY_CODE_COUNT = 10;
const HALF = 5;

function randomChars(n: number): string {
  let s = "";
  for (let i = 0; i < n; i++) s += RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)];
  return s;
}

/** One code, `xxxxx-xxxxx` (about 49 bits). */
export function generateRecoveryCode(): string {
  return `${randomChars(HALF)}-${randomChars(HALF)}`;
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const set = new Set<string>();
  while (set.size < count) set.add(generateRecoveryCode());
  return [...set];
}

/**
 * Canonical form (`xxxxx-xxxxx`) of user input, ignoring case, dashes and whitespace.
 * Null if it cannot be a recovery code.
 */
export function normalizeRecoveryCode(input: string): string | null {
  const s = input.toLowerCase().replace(/[\s-]/g, "");
  if (s.length !== HALF * 2) return null;
  for (const ch of s) if (!RECOVERY_ALPHABET.includes(ch)) return null;
  return `${s.slice(0, HALF)}-${s.slice(HALF)}`;
}
