export type RangeDecision =
  | { kind: "full" }
  | { kind: "partial"; start: number; end: number }
  | { kind: "unsatisfiable" };

/**
 * A single `bytes=a-b`, `a-` or `-n` range. A multi-range or malformed header is ignored (the
 * whole object is sent); a range outside the object is unsatisfiable (416).
 */
export function parseRange(header: string | undefined, size: number): RangeDecision {
  if (!header) return { kind: "full" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return { kind: "full" };
  const a = m[1] ?? "";
  const b = m[2] ?? "";
  if (a === "" && b === "") return { kind: "full" };
  if (a === "") {
    const n = Number(b);
    if (!Number.isSafeInteger(n)) return { kind: "full" };
    if (n === 0 || size === 0) return { kind: "unsatisfiable" };
    return { kind: "partial", start: Math.max(size - n, 0), end: size - 1 };
  }
  const start = Number(a);
  if (!Number.isSafeInteger(start)) return { kind: "full" };
  let end = b === "" ? size - 1 : Number(b);
  if (!Number.isSafeInteger(end)) return { kind: "full" };
  if (b !== "" && end < start) return { kind: "full" };
  if (start >= size) return { kind: "unsatisfiable" };
  end = Math.min(end, size - 1);
  return { kind: "partial", start, end };
}

/** `If-Range` carries a strong ETag (quoted); anything else (a date, a weak tag) means "no match". */
export function ifRangeMatches(header: string | undefined, etag: string | null): boolean {
  if (header === undefined) return true;
  if (!etag) return false;
  return header.trim() === `"${etag}"`;
}

/** RFC 5987 `filename*` value. */
export function encodeFilename(name: string): string {
  return encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
