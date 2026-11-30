/**
 * Turn free text into a safe FTS5 query: alphanumeric tokens (unicode letters and digits only),
 * each one a quoted prefix match (`"token"*`), joined by implicit AND. Returns null when nothing
 * is left, so quotes, operators and `*` in the input can never reach the FTS parser.
 */
export function ftsQuery(raw: string): string | null {
  const tokens = raw.match(/[\p{L}\p{N}]+/gu);
  if (!tokens || tokens.length === 0) return null;
  return tokens
    .slice(0, 12)
    .map((t) => `"${t}"*`)
    .join(" ");
}
