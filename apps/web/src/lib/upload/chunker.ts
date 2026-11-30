/** Pure chunk maths. `chunkBytes` always comes from the session, never from a constant. Parts are 1-based. */

export function chunkCount(size: number, chunkBytes: number): number {
  if (size <= 0 || chunkBytes <= 0) return 0;
  return Math.ceil(size / chunkBytes);
}

export type ChunkRange = { n: number; start: number; end: number; length: number };

/** Byte range of part `n` (1-based). The last part is the remainder and may be short. */
export function chunkRange(size: number, chunkBytes: number, n: number): ChunkRange {
  const count = chunkCount(size, chunkBytes);
  if (!Number.isInteger(n) || n < 1 || n > count) throw new RangeError(`part ${n} out of range`);
  const start = (n - 1) * chunkBytes;
  const end = Math.min(size, start + chunkBytes);
  return { n, start, end, length: end - start };
}

/** Part numbers still to send, ascending, given the parts the server already holds. */
export function missingParts(count: number, received: readonly number[] = []): number[] {
  const have = new Set(received);
  const out: number[] = [];
  for (let n = 1; n <= count; n++) if (!have.has(n)) out.push(n);
  return out;
}
