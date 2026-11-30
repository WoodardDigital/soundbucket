/** Pure parsing of music folder and file names (fallbacks only: tags win). */
import { foldDiacritics } from "./metadata.js";

/** Lower-cased, diacritics folded, whitespace collapsed. The identity of an artist or album name. */
export function normName(s: string): string {
  return foldDiacritics(s).toLowerCase().replace(/\s+/g, " ").trim();
}

const DISC_FOLDER = /^(?:cd|disc|disk)[\s._-]*(\d+)$/i;

/** `CD1`, `Disc 2`, `disk_03`: the disc number, or null when the folder is anything else. */
export function discFolderNumber(name: string): number | null {
  const m = DISC_FOLDER.exec(name.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n > 0 ? n : null;
}

const YEAR = "(?:19|20)\\d{2}";
const LEADING_YEAR = new RegExp(`^(?:\\((${YEAR})\\)|\\[(${YEAR})\\]|(${YEAR})\\s+[-–—])\\s*(.+)$`);
const TRAILING_YEAR = new RegExp(`^(.+?)\\s*(?:\\((${YEAR})\\)|\\[(${YEAR})\\])$`);

export interface ParsedAlbumFolder {
  title: string;
  year: number | null;
}

/**
 * Album folder name: a leading `(2019)`, `[2019]` or `2019 - ` year, a trailing `(2019)` or
 * `[2019]` year, and a leading `Artist - ` equal to the artist hint. Edition decorations such as
 * `(Deluxe Edition)` stay in the title.
 */
export function parseAlbumFolder(name: string, artistHint: string | null): ParsedAlbumFolder {
  let rest = name.trim();
  let year: number | null = null;
  const leadingYear = () => {
    const m = LEADING_YEAR.exec(rest);
    if (m) {
      year ??= Number(m[1] ?? m[2] ?? m[3]);
      rest = (m[4] ?? "").trim();
    }
  };
  leadingYear();
  if (artistHint) {
    const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(rest);
    if (m && normName(m[1] ?? "") === normName(artistHint)) rest = (m[2] ?? "").trim();
  }
  leadingYear();
  const t = TRAILING_YEAR.exec(rest);
  if (t) {
    year ??= Number(t[2] ?? t[3]);
    rest = (t[1] ?? "").trim();
  }
  return { title: rest || name.trim(), year };
}

export interface ParsedTrackName {
  title: string;
  number: number | null;
  /** Only from the `D-TT` form. */
  disc: number | null;
}

/**
 * File basename without extension: `01 - Title`, `01. Title`, `01 Title`, `1-03 Title`,
 * `1.03 Title`, `A1 Title` (vinyl side, no number), or no number at all.
 */
export function parseTrackName(base: string): ParsedTrackName {
  const name = base.trim();
  let m = /^(\d{1,2})[-.](\d{2,3})[\s._-]+(.+)$/.exec(name);
  if (m) return { disc: Number(m[1]), number: Number(m[2]), title: (m[3] ?? "").trim() };
  m = /^(\d{1,3})[\s._-]+(.+)$/.exec(name);
  if (m && (m[2] ?? "").trim())
    return { disc: null, number: Number(m[1]), title: (m[2] ?? "").trim() };
  m = /^[A-Da-d](\d{1,2})[\s._-]+(.+)$/.exec(name);
  if (m) return { disc: null, number: null, title: (m[2] ?? "").trim() };
  m = /^(\d{1,3})$/.exec(name);
  if (m) return { disc: null, number: Number(m[1]), title: name };
  return { disc: null, number: null, title: name };
}
