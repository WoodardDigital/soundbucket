/** Pure parsing of ABS-style folder names (`Vol 1 - 2019 - Title (2019) {Narrator}`). */

export interface ParsedTitle {
  title: string;
  sequence: string | null;
  year: number | null;
  narrator: string | null;
}

const SEQUENCE = /^(?:(?:vol(?:ume)?|book)\.?\s*)?(\d{1,3}(?:\.\d+)?)\s+[-–—]\s+(.+)$/i;
const LEADING_YEAR = /^((?:1[5-9]|20)\d{2})\s+[-–—]\s+(.+)$/;
const PAREN_YEAR = /\s*\(((?:1[5-9]|20)\d{2})\)\s*/;
const NARRATOR = /\s*\{([^{}]+)\}\s*$/;

/**
 * Applied in this order, each part optional: leading sequence (only when the book has a series,
 * otherwise it stays in the title), a year (`(2019)` or a leading `2019 - `), a trailing
 * `{Narrator}`. The rest is the title.
 */
export function parseTitleFolder(name: string, hasSeries: boolean): ParsedTitle {
  let rest = name.trim();
  let sequence: string | null = null;
  let year: number | null = null;
  let narrator: string | null = null;

  const n = NARRATOR.exec(rest);
  if (n) {
    narrator = n[1]?.trim() || null;
    rest = rest.slice(0, n.index).trim();
  }
  if (hasSeries) {
    const m = SEQUENCE.exec(rest);
    if (m) {
      sequence = m[1] ?? null;
      rest = (m[2] ?? "").trim();
    }
  }
  const ly = LEADING_YEAR.exec(rest);
  if (ly) {
    year = Number(ly[1]);
    rest = (ly[2] ?? "").trim();
  }
  const py = PAREN_YEAR.exec(rest);
  if (py) {
    year ??= Number(py[1]);
    rest = `${rest.slice(0, py.index)} ${rest.slice(py.index + py[0].length)}`.trim();
  }
  return { title: rest || name.trim(), sequence, year, narrator };
}
