/**
 * Loose `.m4b` files sharing a folder (`Author/A.m4b`, `Author/B.m4b`) are usually separate
 * single-file books, but `Part 1.m4b` / `Part 2.m4b` of one book look the same on disk. Grouping
 * only marks such a folder a split candidate; after probing, these pure functions decide.
 */
import { parseTitleFolder } from "./folder-names.js";
import type { BookGroup } from "./group.js";
import { basename, stripExtension } from "./keys.js";
import type { Tags } from "./metadata.js";

export type SplitDecision = "merge" | "split";

const fold = (v: string | undefined | null): string =>
  (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/** The identity tag of a file: `album`, else `title`; trimmed and case-folded; "" when neither. */
export function bookTag(tags: Tags | null | undefined): string {
  if (!tags) return "";
  return fold(tags.album) || fold(tags.title);
}

const PART_NAME = /(?:^|[\s._-])(?:part|pt|disc|disk|cd)[\s._-]*0*\d+(?:\s*(?:of|\/)\s*\d+)?\s*$/i;
const TRAILING_NUMBER = /[\s._-]*\d+\s*$/;

/**
 * True when every file name (extension stripped) looks like a numbered piece of one book: ends in
 * `Part 1`, `Pt 02`, `Disc 1`, `CD2` (also inside `Book 1 - Part 3`), or all names are identical
 * apart from a trailing number (a bare number counts as an empty stem).
 */
export function namesLookLikeParts(names: string[]): boolean {
  if (names.length < 2) return false;
  if (names.every((n) => PART_NAME.test(n.trim()))) return true;
  const stems: string[] = [];
  for (const n of names) {
    if (!TRAILING_NUMBER.test(n)) return false;
    stems.push(fold(n.replace(TRAILING_NUMBER, "")));
  }
  return stems.every((s) => s === stems[0]);
}

/**
 * One book or several? `tags` is null for a file that could not be probed. When every file has an
 * `album`/`title` tag they decide (all equal means one book). When any is missing the file names
 * decide. `prior` (how the folder is stored now) wins when a probe failed, so a transient failure
 * cannot flip an existing layout.
 */
export function decideSplit(
  files: { key: string; tags: Tags | null }[],
  prior: SplitDecision | null = null,
): SplitDecision {
  if (files.length < 2) return "merge";
  if (prior && files.some((f) => f.tags === null)) return prior;
  const ids = files.map((f) => bookTag(f.tags));
  if (ids.every((i) => i !== "")) return ids.every((i) => i === ids[0]) ? "merge" : "split";
  return namesLookLikeParts(files.map((f) => stripExtension(basename(f.key)))) ? "merge" : "split";
}

/**
 * One group per file. The folder holding the files plays the role a book folder's parent plays:
 * first segment is the author, second the series. The title comes from the `album` tag, else the
 * `title` tag, else the file name parsed like a book folder name.
 */
export function splitGroup(
  prefix: string,
  group: BookGroup,
  tagsByKey: Map<string, Tags | null>,
): BookGroup[] {
  const dir = group.sourceKey.slice(prefix.length).replace(/\/$/, "");
  const segs = dir === "" ? [] : dir.split("/");
  const author = segs[0] ?? null;
  const series = segs[1] ?? null;
  const warnings: string[] = [];
  if (segs.length > 2) {
    warnings.push(
      `${group.sourceKey}: more than two folder levels above the book; ignoring ${segs.slice(2).join("/")}`,
    );
  }
  return group.audioKeys.map((key, i) => {
    const tags = tagsByKey.get(key) ?? null;
    const tagTitle = tags ? (tags.album ?? "").trim() || (tags.title ?? "").trim() || null : null;
    const parsed = parseTitleFolder(stripExtension(basename(key)), series !== null);
    // Tags unknown (an already-split folder that was not probed this scan): leave the title to the
    // metadata merge, which reads the tags if the book is re-probed.
    const title = tagsByKey.has(key) ? (tagTitle ?? parsed.title) : null;
    return {
      sourceKey: key,
      audioKeys: [key],
      coverKey: group.coverKey,
      preferEmbeddedCover: true,
      folder: {
        author,
        series,
        sequence: parsed.sequence,
        title,
        year: parsed.year,
        narrator: parsed.narrator,
      },
      warnings: i === 0 ? warnings : [],
    };
  });
}
