import type { BookGroup } from "./group.js";
import { basename, stripExtension } from "./keys.js";

export type Tags = Record<string, string>;

export interface ItemMetadata {
  title: string;
  sortTitle: string;
  subtitle: string | null;
  authors: string[];
  narrators: string[];
  series: { name: string; sequence: string | null } | null;
  publishYear: number | null;
  /** Sermons only: `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. */
  preachedOn: string | null;
  description: string | null;
  asin: string | null;
  isbn: string | null;
  language: string | null;
}

const clean = (v: string | undefined | null): string | null => {
  const t = v?.trim();
  return t ? t : null;
};

/** Split a multi-person string on `;` and ` & `. */
export function splitNames(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(/;| & /)) {
    const t = part.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

export function foldDiacritics(s: string): string {
  return s.normalize("NFD").replace(/\p{M}+/gu, "");
}

/** Lower-cased, leading `the `/`a `/`an ` removed, diacritics folded. */
export function sortTitle(title: string): string {
  const t = foldDiacritics(title.trim().toLowerCase());
  return t.replace(/^(?:the|a|an)\s+/, "") || t;
}

/** `Last, First` for a two-or-more word name (last token first), else the name unchanged. */
export function sortName(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length < 2) return name.trim();
  const last = parts[parts.length - 1] as string;
  return `${last}, ${parts.slice(0, -1).join(" ")}`;
}

const pick = (tags: Tags, ...names: string[]): string | null => {
  for (const n of names) {
    const v = clean(tags[n]);
    if (v) return v;
  }
  return null;
};

const pad = (n: number) => String(n).padStart(2, "0");

function validDate(y: number, m: number, d: number): boolean {
  if (y < 1500 || y > 2100 || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** A leading date in a file-name title (the one `preached_on` reads) is not part of the title. */
function withoutLeadingDate(title: string): string {
  const m = /^(\d{4}[-.]\d{1,2}[-.]\d{1,2}|\d{1,2}-\d{1,2}-\d{4})[\s._:-]+(\S.*)$/.exec(
    title.trim(),
  );
  return m && fullDateIn(m[1] as string) !== null ? (m[2] as string) : title;
}

/** A full date inside a file name: `1985-03-10`, `1985.03.10` or `03-10-1985` (dashes only, month first). */
function fullDateIn(name: string): string | null {
  const iso = /(?<!\d)(\d{4})[-.](\d{1,2})[-.](\d{1,2})(?!\d)/.exec(name);
  if (iso && validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]))) {
    return `${iso[1]}-${pad(Number(iso[2]))}-${pad(Number(iso[3]))}`;
  }
  const us = /(?<![\d.])(\d{1,2})-(\d{1,2})-(\d{4})(?![\d.])/.exec(name);
  if (us && validDate(Number(us[3]), Number(us[1]), Number(us[2]))) {
    return `${us[3]}-${pad(Number(us[1]))}-${pad(Number(us[2]))}`;
  }
  return null;
}

/** A date tag value: `1985-03-10`, `1985-03-10T08:00:00`, `1985/03/10`, `19850310` or `1985-03`; else null. */
function tagDate(v: string | null): { full: string | null; year: number | null } {
  if (!v) return { full: null, year: null };
  const t = v.trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/.exec(t) ?? /^(\d{4})(\d{2})(\d{2})$/.exec(t);
  if (m && validDate(Number(m[1]), Number(m[2]), Number(m[3]))) {
    return { full: `${m[1]}-${pad(Number(m[2]))}-${pad(Number(m[3]))}`, year: null };
  }
  m = /^(\d{4})[-/.](\d{1,2})$/.exec(t);
  if (m && validDate(Number(m[1]), Number(m[2]), 1)) {
    return { full: `${m[1]}-${pad(Number(m[2]))}`, year: null };
  }
  m = /^(\d{4})$/.exec(t);
  if (m && validDate(Number(m[1]), 1, 1)) return { full: null, year: Number(m[1]) };
  return { full: null, year: null };
}

/**
 * When a sermon was preached. A full date in the file name wins, then a `date` / `recording_date` /
 * `TDRC` tag that parses (a full date or a year and month), then a bare year: the file name's
 * (`(1985)` or `1985`), a year-only date tag, the `year` tag. Anything unparseable is null.
 */
export function parsePreachedOn(fileBase: string, tags: Tags): string | null {
  const byName = fullDateIn(fileBase);
  if (byName) return byName;
  const get = (...keys: string[]) => {
    for (const k of keys) {
      const hit = Object.keys(tags).find((x) => x.toLowerCase() === k);
      const v = hit ? clean(tags[hit]) : null;
      if (v) return v;
    }
    return null;
  };
  let tagYear: number | null = null;
  for (const k of ["date", "recording_date", "tdrc"]) {
    const d = tagDate(get(k));
    if (d.full) return d.full;
    tagYear ??= d.year;
  }
  const paren = /\(((?:1[5-9]|20)\d{2})\)/.exec(fileBase);
  if (paren) return paren[1] as string;
  // A bare year only counts at the start or the end of the name (its first or last word), never
  // mid-title ("The Year 2000 Problem") or after a dot ("John 3.16.1985").
  const words = fileBase.trim().split(/\s+/);
  for (const w of [words[0] ?? "", words[words.length - 1] ?? ""]) {
    const bare = /(?<![\d.])((?:1[5-9]|20)\d{2})(?![\d.])/.exec(w);
    if (bare) return bare[1] as string;
  }
  if (tagYear !== null) return String(tagYear);
  const y = /^\s*(\d{4})/.exec(get("year") ?? "");
  return y && validDate(Number(y[1]), 1, 1) ? (y[1] as string) : null;
}

/** Merge folder-derived and tag-derived values. Folder names win; tags fill gaps. Pure. */
export function mergeMetadata(
  group: BookGroup,
  firstTags: Tags,
  isSingleFile: boolean,
): ItemMetadata {
  const f = group.folder;
  const base = stripExtension(basename(group.audioKeys[0] ?? ""));
  // A sermon's `album` tag is usually the church or a series, so it never names the message.
  const title =
    group.layout === "sermon"
      ? (pick(firstTags, "title") ?? withoutLeadingDate(clean(f.title) ?? base))
      : (clean(f.title) ??
        pick(firstTags, "album") ??
        (isSingleFile ? pick(firstTags, "title") : null) ??
        base);

  const authors = f.author ? [f.author] : splitNames(pick(firstTags, "album_artist", "artist"));
  const narrators = f.narrator
    ? splitNames(f.narrator)
    : splitNames(pick(firstTags, "narrator", "composer"));

  let series: ItemMetadata["series"] = null;
  if (f.series) series = { name: f.series, sequence: f.sequence };
  else {
    const name = pick(firstTags, "series");
    if (name) series = { name, sequence: pick(firstTags, "series-part", "series_part") };
  }

  const yearTag = pick(firstTags, "date", "year");
  const yearFromTag = yearTag && /^\d{4}/.test(yearTag) ? Number(yearTag.slice(0, 4)) : null;
  const description = pick(firstTags, "description", "comment");
  return {
    title,
    sortTitle: sortTitle(title),
    subtitle: pick(firstTags, "subtitle"),
    authors,
    narrators,
    series,
    publishYear: f.year ?? yearFromTag,
    preachedOn: group.layout === "sermon" ? parsePreachedOn(base, firstTags) : null,
    description: description ? description.slice(0, 10_000) : null,
    asin: pick(firstTags, "asin", "audible_asin"),
    isbn: pick(firstTags, "isbn"),
    language: pick(firstTags, "language"),
  };
}

/** Numeric `disc`/`track` tag (`3/12` gives 3). */
export function numericTag(v: string | undefined): number | null {
  if (!v) return null;
  const m = /^\s*(\d+)/.exec(v);
  return m ? Number(m[1]) : null;
}
