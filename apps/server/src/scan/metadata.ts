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
      ? (pick(firstTags, "title") ?? clean(f.title) ?? base)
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
