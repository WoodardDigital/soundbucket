/**
 * Pure grouping of a music listing into albums (`PHASE3-SPEC.md` 3a.4). Keys are relative to the
 * library prefix. The folder pass runs before probing; `splitByTags` runs after, once the album
 * tags are known.
 */
import {
  basename,
  extensionOf,
  MUSIC_COVER_NAMES,
  naturalCompare,
  stripExtension,
} from "./keys.js";
import { discFolderNumber, normName, parseAlbumFolder } from "./music-names.js";

export interface AlbumHints {
  artist: string | null;
  title: string | null;
  year: number | null;
}

export interface FolderGroup {
  /** The album folder relative to the library root, no trailing slash; `""` for the root. */
  folderRel: string;
  /** Full folder prefix including the library prefix (root: the library prefix itself). */
  sourceKey: string;
  /** Prefix of tag-split source keys: `""` for the root, else `sourceKey`. */
  splitPrefix: string;
  /** Root files and files in a folder that also holds other albums are always split by tag. */
  forceSplit: boolean;
  /** Relative keys in natural order. */
  audioRels: string[];
  coverRel: string | null;
  /** Disc number of files that live in a merged disc folder. */
  discByRel: Map<string, number>;
  hints: AlbumHints;
  warnings: string[];
}

export interface AlbumGroup {
  sourceKey: string;
  folderRel: string;
  rels: string[];
  coverRel: string | null;
  discByRel: Map<string, number>;
  hints: AlbumHints;
  /** Produced by a tag split (the source key ends in `#<album>`). */
  split: boolean;
}

const dirParts = (rel: string): string[] => rel.split("/").slice(0, -1);

const IMAGE_RANK = [".jpg", ".jpeg", ".png", ".webp"];

function coverScore(rel: string, albumDepth: number): [number, number, number, string] {
  const name = MUSIC_COVER_NAMES.indexOf(stripExtension(basename(rel)).toLowerCase());
  const ext = IMAGE_RANK.indexOf(extensionOf(rel));
  // Cover in the album folder itself before one in a merged disc folder.
  const depth = dirParts(rel).length - albumDepth;
  return [name, ext, depth, rel];
}

export function groupFolders(
  libraryPrefix: string,
  audioRels: string[],
  coverRels: string[],
): FolderGroup[] {
  interface Acc {
    rels: string[];
    discByRel: Map<string, number>;
    discDirs: Set<string>;
  }
  const byFolder = new Map<string, Acc>();
  for (const rel of audioRels) {
    let parts = dirParts(rel);
    let disc: number | null = null;
    const last = parts[parts.length - 1];
    if (last !== undefined) {
      const n = discFolderNumber(last);
      if (n !== null) {
        disc = n;
        parts = parts.slice(0, -1);
      }
    }
    const folder = parts.join("/");
    let acc = byFolder.get(folder);
    if (!acc) {
      acc = { rels: [], discByRel: new Map(), discDirs: new Set() };
      byFolder.set(folder, acc);
    }
    acc.rels.push(rel);
    if (disc !== null) {
      acc.discByRel.set(rel, disc);
      acc.discDirs.add(dirParts(rel).join("/"));
    }
  }

  const folders = [...byFolder.keys()];
  const out: FolderGroup[] = [];
  for (const folder of folders.sort(naturalCompare)) {
    const acc = byFolder.get(folder) as Acc;
    const parts = folder === "" ? [] : folder.split("/");
    const warnings: string[] = [];
    const mixed = folders.some(
      (f) => f !== folder && (folder === "" || f.startsWith(`${folder}/`)),
    );
    const forceSplit = folder === "" || mixed;

    const hints: AlbumHints = { artist: null, title: null, year: null };
    if (!forceSplit && parts.length > 0) {
      const above = parts.slice(0, -1);
      if (above.length === 1 || above.length === 2) hints.artist = above[0] ?? null;
      else if (above.length > 2) {
        warnings.push(
          `${libraryPrefix}${folder}/: more than two folder levels above the album; no artist hint`,
        );
      }
      const parsed = parseAlbumFolder(parts[parts.length - 1] as string, hints.artist);
      hints.title = parsed.title;
      hints.year = parsed.year;
    }

    let coverRel: string | null = null;
    if (!forceSplit) {
      const albumDepth = parts.length;
      const dirs = new Set([folder, ...acc.discDirs]);
      const candidates = coverRels.filter((c) => dirs.has(dirParts(c).join("/")));
      candidates.sort((a, b) => {
        const x = coverScore(a, albumDepth);
        const y = coverScore(b, albumDepth);
        for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
        return naturalCompare(a, b);
      });
      coverRel = candidates[0] ?? null;
    }
    out.push({
      folderRel: folder,
      sourceKey: folder === "" ? libraryPrefix : `${libraryPrefix}${folder}/`,
      splitPrefix: folder === "" ? "" : `${libraryPrefix}${folder}/`,
      forceSplit,
      audioRels: acc.rels.sort(naturalCompare),
      coverRel,
      discByRel: acc.discByRel,
      hints,
      warnings,
    });
  }
  return out;
}

/** Normalised album tag, or `unknown`. */
export const albumSlug = (album: string | null): string =>
  album ? normName(album).replace(/[/#]/g, "-") || "unknown" : "unknown";

/**
 * Tag pass. `albums` has the album tag (or null) of every file of the folder. Forced folders are
 * split by tag always; others only when two or more distinct tags each cover at least two files
 * (a stray mis-tagged file does not split the folder).
 */
export function splitByTags(g: FolderGroup, albums: Map<string, string | null>): AlbumGroup[] {
  const single = (): AlbumGroup[] => [
    {
      sourceKey: g.sourceKey,
      folderRel: g.folderRel,
      rels: g.audioRels,
      coverRel: g.coverRel,
      discByRel: g.discByRel,
      hints: g.hints,
      split: false,
    },
  ];
  const slugOf = (rel: string) => albumSlug(albums.get(rel) ?? null);
  const counts = new Map<string, number>();
  for (const rel of g.audioRels) {
    const tag = albums.get(rel);
    if (tag && normName(tag)) counts.set(slugOf(rel), (counts.get(slugOf(rel)) ?? 0) + 1);
  }
  if (!g.forceSplit) {
    const distinct = [...counts.values()];
    if (distinct.length < 2 || distinct.some((n) => n < 2)) return single();
  }
  // Untagged files join the largest tagged group of the folder (ties: the first in file order);
  // in a forced folder with no tagged file they stay together as `unknown`.
  let fallback = "unknown";
  if (!g.forceSplit && counts.size > 0) {
    let best = -1;
    for (const rel of g.audioRels) {
      const s = slugOf(rel);
      const n = counts.get(s) ?? 0;
      if (s !== "unknown" && n > best) {
        best = n;
        fallback = s;
      }
    }
  }
  const groups = new Map<string, AlbumGroup>();
  for (const rel of g.audioRels) {
    const tag = albums.get(rel);
    const slug = tag && normName(tag) ? slugOf(rel) : fallback;
    let grp = groups.get(slug);
    if (!grp) {
      grp = {
        sourceKey: `${g.splitPrefix}#${slug}`,
        folderRel: g.folderRel,
        rels: [],
        coverRel: null,
        discByRel: g.discByRel,
        hints: g.hints,
        split: true,
      };
      groups.set(slug, grp);
    }
    grp.rels.push(rel);
  }
  return [...groups.values()];
}
