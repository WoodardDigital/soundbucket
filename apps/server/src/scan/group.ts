import { parseTitleFolder } from "./folder-names.js";
import {
  basename,
  COVER_NAMES,
  dirname,
  extensionOf,
  naturalCompare,
  stripExtension,
} from "./keys.js";

export interface BookGroup {
  /** Full folder prefix (library prefix included, trailing `/`) or, for a loose file, its key. */
  sourceKey: string;
  /** Full keys, natural-sorted by relative key. */
  audioKeys: string[];
  /** Full key of the sidecar cover image, if any. */
  coverKey: string | null;
  folder: {
    author: string | null;
    series: string | null;
    sequence: string | null;
    title: string | null;
    year: number | null;
    narrator: string | null;
  };
  warnings: string[];
  /**
   * Folder holds two or more `.m4b` files and nothing else: whether that is one book or several
   * depends on the files' tags, so the scanner decides after probing (see `split.ts`).
   */
  splitCandidate?: boolean;
  /** Prefer the file's embedded cover over `coverKey` (a folder cover shared by split books). */
  preferEmbeddedCover?: boolean;
  /**
   * `sermon`: the group is one file of a sermons library. Its title comes from the file's `title`
   * tag first (never the `album` tag), and no Audnexus lookup applies.
   */
  layout?: "sermon";
}

const DISC_FOLDER = /^(cd|disc|disk|part)[\s._-]*\d+$/i;

/** Drop trailing disc folders: `Author/Book/CD 1` becomes `Author/Book`. */
function collapseDiscs(dir: string): string {
  const segs = dir === "" ? [] : dir.split("/");
  while (segs.length > 0 && DISC_FOLDER.test(segs[segs.length - 1] ?? "")) segs.pop();
  return segs.join("/");
}

const coverRank = (rel: string): number => {
  const name = stripExtension(basename(rel)).toLowerCase();
  const ext = extensionOf(rel);
  return (
    COVER_NAMES.indexOf(name) * 10 +
    (ext === ".jpg" || ext === ".jpeg" ? 0 : ext === ".png" ? 1 : 2)
  );
};

/**
 * Turn the current listing into books. `audioRel` and `coverRel` are keys relative to the library
 * `prefix` (which ends in `/`).
 */
export function groupBooks(prefix: string, audioRel: string[], coverRel: string[]): BookGroup[] {
  const byDir = new Map<string, string[]>();
  for (const rel of audioRel) {
    const dir = collapseDiscs(dirname(rel));
    const list = byDir.get(dir);
    if (list) list.push(rel);
    else byDir.set(dir, [rel]);
  }

  const coversByDir = new Map<string, string[]>();
  for (const rel of coverRel) {
    const dir = dirname(rel);
    const list = coversByDir.get(dir);
    if (list) list.push(rel);
    else coversByDir.set(dir, [rel]);
  }

  const groups: BookGroup[] = [];
  for (const [dir, files] of byDir) {
    files.sort(naturalCompare);
    if (dir === "") {
      // Loose files at the library root: each is its own book.
      for (const rel of files) {
        groups.push({
          sourceKey: prefix + rel,
          audioKeys: [prefix + rel],
          coverKey: null,
          folder: {
            author: null,
            series: null,
            sequence: null,
            title: null,
            year: null,
            narrator: null,
          },
          warnings: [],
        });
      }
      continue;
    }
    const segs = dir.split("/");
    const folderName = segs[segs.length - 1] ?? dir;
    const above = segs.slice(0, -1);
    const warnings: string[] = [];
    const author = above[0] ?? null;
    const series = above[1] ?? null;
    if (above.length > 2) {
      warnings.push(
        `${prefix}${dir}/: more than two folder levels above the book; ignoring ${above.slice(2).join("/")}`,
      );
    }
    const parsed = parseTitleFolder(folderName, series !== null);
    const covers = (coversByDir.get(dir) ?? []).slice().sort((a, b) => coverRank(a) - coverRank(b));
    const cover = covers[0];
    groups.push({
      sourceKey: `${prefix}${dir}/`,
      audioKeys: files.map((r) => prefix + r),
      coverKey: cover ? prefix + cover : null,
      ...(files.length >= 2 && files.every((r) => extensionOf(r) === ".m4b")
        ? { splitCandidate: true }
        : {}),
      folder: {
        author,
        series,
        sequence: parsed.sequence,
        title: parsed.title,
        year: parsed.year,
        narrator: parsed.narrator,
      },
      warnings,
    });
  }
  groups.sort((a, b) => naturalCompare(a.sourceKey, b.sourceKey));
  return groups;
}

/**
 * Sermons libraries: every audio file is its own book. Folders read `Preacher/[Series/]file`: the
 * first folder is the author, a second one the series (a leading number in the file name is then
 * the sequence). Deeper folders are ignored with a warning. Files at the root have no author. The
 * cover is the best image in the file's own folder.
 */
export function groupSermons(prefix: string, audioRel: string[], coverRel: string[]): BookGroup[] {
  const coversByDir = new Map<string, string[]>();
  for (const rel of coverRel) {
    const dir = dirname(rel);
    const list = coversByDir.get(dir);
    if (list) list.push(rel);
    else coversByDir.set(dir, [rel]);
  }
  const groups: BookGroup[] = [];
  for (const rel of audioRel) {
    const dir = dirname(rel);
    const segs = dir === "" ? [] : dir.split("/");
    const warnings: string[] = [];
    const author = segs[0] ?? null;
    const series = segs[1] ?? null;
    if (segs.length > 2) {
      warnings.push(
        `${prefix}${rel}: more than two folder levels above the sermon; ignoring ${segs.slice(2).join("/")}`,
      );
    }
    const parsed = parseTitleFolder(stripExtension(basename(rel)), series !== null);
    const cover = (coversByDir.get(dir) ?? [])
      .slice()
      .sort((a, b) => coverRank(a) - coverRank(b))[0];
    groups.push({
      sourceKey: prefix + rel,
      audioKeys: [prefix + rel],
      coverKey: cover ? prefix + cover : null,
      folder: {
        author,
        series,
        sequence: parsed.sequence,
        title: parsed.title,
        year: parsed.year,
        narrator: null,
      },
      warnings,
      preferEmbeddedCover: true,
      layout: "sermon",
    });
  }
  groups.sort((a, b) => naturalCompare(a.sourceKey, b.sourceKey));
  return groups;
}

export interface OrderableFile {
  key: string;
  disc: number | null;
  track: number | null;
}

/**
 * If every file has numeric disc and track tags, `(disc, track)` decides the order; otherwise the
 * natural order of the keys (the input order) stays.
 */
export function orderByTags<T extends OrderableFile>(files: T[]): T[] {
  if (files.length < 2 || files.some((f) => f.disc === null && f.track === null)) return files;
  if (files.some((f) => f.track === null)) return files;
  return files
    .map((f, i) => ({ f, i }))
    .sort(
      (a, b) =>
        (a.f.disc ?? 1) - (b.f.disc ?? 1) || (a.f.track ?? 0) - (b.f.track ?? 0) || a.i - b.i,
    )
    .map((x) => x.f);
}
