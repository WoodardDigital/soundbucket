import { randomInt } from "node:crypto";
import { sql } from "drizzle-orm";

/** A random source in `[0, 1)`. Injected everywhere so tests can seed it; nothing uses `Math.random`. */
export type Random = () => number;

/** Small, fast, seedable generator (mulberry32). Deterministic for a given seed. */
export function mulberry32(seed: number): Random {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The production source: the OS CSPRNG. */
export const systemRandom: Random = () => randomInt(0, 2 ** 32) / 2 ** 32;

/** 32-bit FNV-1a hash of a string (for seeding a generator from a name and a day). */
export function hashSeed(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A shuffled copy (Fisher-Yates). */
export function shuffled<T>(items: readonly T[], rng: Random): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const a = out[i] as T;
    out[i] = out[j] as T;
    out[j] = a;
  }
  return out;
}

/** A random odd multiplier in `[1, 2^31 - 2]` for the SQL `rowid * k % 2147483647` scramble. */
export const scrambleKey = (rng: Random): number => 1 + 2 * Math.floor(rng() * 1_073_741_822);

/** Bind a list of values as `?, ?, ?` (values are always parameters). */
export const idList = (ids: readonly string[]) =>
  sql.join(
    ids.map((i) => sql`${i}`),
    sql`, `,
  );

/** Run `fn` over `ids` in chunks of 400 (SQLite's variable limit is far higher; this keeps plans small). */
export function chunks<T>(items: readonly T[], size = 400): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export class MusicError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MusicError";
  }
}
