/**
 * Pure placement of uploaded files (PHASE5-SPEC 5a.5): name hygiene, chunk math, and the
 * destination folder for book and music batches. Nothing here does I/O; folder reuse takes an
 * injected async `lookup` that lists the immediate sub-folders of a library-relative parent.
 */
import { extensionOf, stripExtension } from "../scan/keys.js";
import { mergeAlbum, UNKNOWN_ALBUM, UNKNOWN_ARTIST } from "../scan/music-merge.js";
import { normName } from "../scan/music-names.js";
import type { TrackTags } from "../scan/music-tags.js";

export type UploadKind = "book" | "music";

export const BOOK_AUDIO_EXTS = [".m4b", ".m4a", ".mp3", ".ogg", ".oga", ".opus", ".flac", ".aac"];
export const MUSIC_AUDIO_EXTS = [".mp3", ".m4a", ".aac", ".flac", ".ogg", ".oga", ".opus", ".wav"];
export const COVER_EXTS = [".jpg", ".jpeg", ".png", ".webp"];

export const MAX_PARTS = 10_000;
export const MAX_SEGMENT_BYTES = 120;
export const MAX_KEY_BYTES = 1000;

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

// --- chunk math ---------------------------------------------------------------------------------

export function chunkCount(size: number, chunkBytes: number): number {
  return Math.max(1, Math.ceil(size / chunkBytes));
}

/** Expected length of part `n` (1-based): `chunk` for all but the last, the remainder for the last. */
export function partLength(size: number, chunkBytes: number, n: number): number {
  const count = chunkCount(size, chunkBytes);
  if (n < 1 || n > count) return 0;
  return n < count ? chunkBytes : size - (count - 1) * chunkBytes;
}

// --- names ---------------------------------------------------------------------------------------

export type NameClass =
  | { ok: true; kind: "audio" | "cover"; ext: string }
  | { ok: false; code: "unsupported_type" };

/** What a file is, from its name alone (also re-checked from content at commit). */
export function classifyName(library: UploadKind, name: string): NameClass {
  const ext = extensionOf(name);
  const audio = library === "book" ? BOOK_AUDIO_EXTS : MUSIC_AUDIO_EXTS;
  if (audio.includes(ext)) return { ok: true, kind: "audio", ext };
  if (COVER_EXTS.includes(ext)) {
    // Windows Media Player's AlbumArt_{GUID}_Large.jpg and friends are junk, not covers.
    if (/^albumart/i.test(name)) return { ok: false, code: "unsupported_type" };
    return { ok: true, kind: "cover", ext };
  }
  return { ok: false, code: "unsupported_type" };
}

export function contentTypeFor(ext: string): string {
  switch (ext) {
    case ".mp3":
      return "audio/mpeg";
    case ".m4b":
    case ".m4a":
      return "audio/mp4";
    case ".aac":
      return "audio/aac";
    case ".flac":
      return "audio/flac";
    case ".ogg":
    case ".oga":
    case ".opus":
      return "audio/ogg";
    case ".wav":
      return "audio/wav";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}

const RESERVED_WIN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
// Bidi embeddings, overrides and isolates can disguise a name; marks (LRM/RLM) stay.
const BIDI_TRICKS = /[‪-‮⁦-⁩]/gu;

function cutBytes(s: string, max: number): string {
  if (bytes(s) <= max) return s;
  const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let out = "";
  for (const { segment } of seg.segment(s)) {
    if (bytes(out) + bytes(segment) > max) break;
    out += segment;
  }
  return out;
}

/** One path segment: NFC, no control characters, no separators, no dots at the edges, bounded. */
export function sanitizeSegment(raw: string, maxBytes = MAX_SEGMENT_BYTES): string {
  let s = raw.normalize("NFC");
  s = s.replace(/\p{Cc}/gu, "").replace(BIDI_TRICKS, "");
  s = s.replace(/[/\\:*?"<>|]/g, "_");
  s = s.replace(/\.{2,}/g, "."); // '..' can never survive into a key
  s = s.replace(/\s+/g, " ");
  s = s.replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
  s = cutBytes(s, maxBytes).replace(/[.\s]+$/, "");
  if (s === "" || s === "." || s === "..") return "Unknown";
  if (RESERVED_WIN.test(s)) s = `${s}_`;
  return s;
}

/** A file name: stem sanitised separately from its (lower-cased) extension, total within the cap. */
export function sanitizeFileName(raw: string): string {
  const ext = extensionOf(raw);
  const stem = sanitizeSegment(stripExtension(raw), MAX_SEGMENT_BYTES - bytes(ext));
  return `${RESERVED_WIN.test(stem) ? `${stem}_` : stem}${ext}`;
}

/** Lower-case, diacritics removed, whitespace collapsed: what "the same folder" means. */
export function foldName(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Use an existing sibling whose folded name equals ours, else our spelling. */
export function reuseFolder(candidate: string, siblings: readonly string[]): string {
  const f = foldName(candidate);
  return siblings.find((s) => foldName(s) === f) ?? candidate;
}

/** Within one session, colliding names (case-insensitive) become `name (2).ext`, `name (3).ext`. */
export function dedupeNames(names: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((n) => {
    const key = n.toLowerCase();
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count === 1) return n;
    const ext = extensionOf(n);
    const stem = n.slice(0, n.length - ext.length);
    let candidate = `${stem} (${count})${ext}`;
    let k = count;
    while (seen.has(candidate.toLowerCase())) candidate = `${stem} (${++k})${ext}`;
    seen.set(candidate.toLowerCase(), 1);
    return candidate;
  });
}

// --- planning -----------------------------------------------------------------------------------

export interface PlanFile {
  /** Position in the session's file list. */
  index: number;
  name: string;
  kind: "audio" | "cover";
  /** Tags of an audio file (all null for a cover). */
  tags: TrackTags | null;
  /** Raw lower-cased container tags (books read `series` and `series-part`). */
  rawTags: Record<string, string>;
}

export interface Hints {
  author?: string;
  title?: string;
  series?: string;
  sequence?: string;
  narrator?: string;
  year?: string;
  artist?: string;
  album?: string;
}

export type Lookup = (parentRel: string) => Promise<string[]>;

export interface Placement {
  index: number;
  /** Library-relative destination folder, with a trailing `/`. */
  folder: string;
  /** Library-relative key. */
  rel: string;
}
export interface Rejection {
  index: number;
  code: "duplicate_cover" | "ambiguous_cover";
}
export interface Plan {
  placements: Placement[];
  rejections: Rejection[];
}

const clean = (v: string | undefined | null): string | undefined => {
  const t = v?.trim();
  return t ? t : undefined;
};
const primaryName = (v: string | null | undefined): string | undefined => clean(v?.split(";")[0]);

/** The inverse of `parseTitleFolder`: `<sequence> - <title> (<year>) {<narrator>}`. */
export function buildTitleFolder(p: {
  title: string;
  series?: string;
  sequence?: string;
  year?: string;
  narrator?: string;
}): string {
  let s = p.title;
  // phase 2 only parses a leading sequence when a series folder sits above the book
  if (p.series && p.sequence) s = `${p.sequence} - ${s}`;
  if (p.year && /^(?:1[5-9]|20)\d{2}$/.test(p.year)) s = `${s} (${p.year})`;
  if (p.narrator) s = `${s} {${p.narrator}}`;
  return s;
}

/** Shorten the folder segments (title first) until `prefixBytes + key` fits `MAX_KEY_BYTES`. */
function fitSegments(prefixBytes: number, folders: string[], file: string): string[] {
  const out = [...folders];
  const total = () => prefixBytes + out.reduce((n, s) => n + bytes(s) + 1, 0) + bytes(file);
  for (const i of [out.length - 1, out.length - 2, out.length - 3]) {
    if (i < 0) continue;
    while (total() > MAX_KEY_BYTES) {
      const cur = out[i] as string;
      if (bytes(cur) <= 8) break;
      out[i] = sanitizeSegment(cutBytes(cur, Math.max(8, bytes(cur) - 16)));
    }
  }
  return out;
}

const leadingTrackNumber = /^\s*\d{1,3}\s*[-._)]?\s+/;

/**
 * One book per session. Hints win over tags. Returns the folder chain and where every file goes.
 * `prefixBytes` is the UTF-8 length of the library prefix (for the 1000-byte key cap).
 */
export async function planBook(
  files: readonly PlanFile[],
  hints: Hints,
  lookup: Lookup,
  prefixBytes = 0,
): Promise<Plan> {
  const audio = files.filter((f) => f.kind === "audio");
  const first = audio[0];
  const t = first?.tags ?? null;
  const author =
    clean(hints.author) ?? primaryName(t?.albumArtist) ?? primaryName(t?.artist) ?? undefined;
  const series = clean(hints.series) ?? clean(first?.rawTags.series);
  const sequence = clean(hints.sequence) ?? clean(first?.rawTags["series-part"]);
  const title =
    clean(hints.title) ??
    clean(t?.album) ??
    (audio.length === 1 ? clean(t?.title) : undefined) ??
    (first ? clean(stripExtension(first.name).replace(leadingTrackNumber, "")) : undefined) ??
    "Unknown";

  const chain: string[] = [];
  let parent = "";
  const step = async (name: string) => {
    const seg = reuseFolder(sanitizeSegment(name), await lookup(parent));
    chain.push(seg);
    parent = `${parent}${seg}/`;
  };
  if (author) await step(author);
  if (series) await step(series);
  const titleFolder = sanitizeSegment(
    buildTitleFolder({
      title,
      series,
      sequence,
      year: clean(hints.year),
      narrator: clean(hints.narrator),
    }),
  );
  await step(titleFolder);

  const names = dedupeNames(audio.map((f) => sanitizeFileName(f.name)));
  const placements: Placement[] = [];
  const rejections: Rejection[] = [];
  let coverTaken = false;
  const longest = names.reduce((n, s) => Math.max(n, bytes(s)), 0);
  const folders = fitSegments(prefixBytes, chain, "x".repeat(Math.max(longest, 16)));
  const folder = `${folders.join("/")}/`;
  let a = 0;
  for (const f of files) {
    if (f.kind === "cover") {
      if (coverTaken) {
        rejections.push({ index: f.index, code: "duplicate_cover" });
        continue;
      }
      coverTaken = true;
      placements.push({ index: f.index, folder, rel: `${folder}cover${extensionOf(f.name)}` });
      continue;
    }
    placements.push({ index: f.index, folder, rel: `${folder}${names[a++] as string}` });
  }
  return { placements, rejections };
}

/**
 * Sermons library: every audio file is its own book, placed as `Preacher/[Series/]<file name>`.
 * The preacher is the author hint, else the file's own artist tags; a file with neither sits at the
 * library root. The series folder comes from the series hint only (tags name a church or a series
 * of something else far too often). A single file with a title hint is named after that title (the
 * scanner reads a sermon's title from its file name), with the sequence number in front when the
 * hint gives one. A cover goes next to the audio when every audio file shares one folder.
 */
export async function planSermons(
  files: readonly PlanFile[],
  hints: Hints,
  lookup: Lookup,
  prefixBytes = 0,
): Promise<Plan> {
  const audio = files.filter((f) => f.kind === "audio");
  const single = audio.length === 1;
  const series = clean(hints.series);
  const placements: Placement[] = [];
  const rejections: Rejection[] = [];

  const folderCache = new Map<string, string>();
  const folderFor = async (preacher: string | undefined): Promise<string[]> => {
    const chain: string[] = [];
    let parent = "";
    const step = async (name: string) => {
      const seg = reuseFolder(sanitizeSegment(name), await lookup(parent));
      chain.push(seg);
      parent = `${parent}${seg}/`;
    };
    if (preacher) await step(preacher);
    if (series) await step(series);
    return chain;
  };

  const stems = audio.map((f) => {
    const ext = extensionOf(f.name);
    const title = single ? clean(hints.title) : undefined;
    if (!title) return f.name;
    const year = clean(hints.year);
    let stem = title;
    if (series && clean(hints.sequence)) stem = `${clean(hints.sequence)} - ${stem}`;
    if (year && /^(?:1[5-9]|20)\d{2}$/.test(year)) stem = `${stem} (${year})`;
    return `${stem}${ext}`;
  });

  // Dedupe within each destination folder, not across the whole batch.
  const byFolder = new Map<string, { file: PlanFile; name: string }[]>();
  const folderOfFile = new Map<number, string>();
  for (const [i, f] of audio.entries()) {
    const t = f.tags;
    const preacher = clean(hints.author) ?? primaryName(t?.albumArtist) ?? primaryName(t?.artist);
    const key = preacher ?? "\u0000";
    let chainStr = folderCache.get(key);
    if (chainStr === undefined) {
      chainStr = (await folderFor(preacher)).join("/");
      folderCache.set(key, chainStr);
    }
    const name = sanitizeFileName(stems[i] as string);
    const list = byFolder.get(chainStr);
    if (list) list.push({ file: f, name });
    else byFolder.set(chainStr, [{ file: f, name }]);
    folderOfFile.set(f.index, chainStr);
  }
  const finalFolders = new Set<string>();
  for (const [chainStr, list] of byFolder) {
    const names = dedupeNames(list.map((x) => x.name));
    const longest = names.reduce((n, s) => Math.max(n, bytes(s)), 16);
    const segs = chainStr === "" ? [] : chainStr.split("/");
    const fit = fitSegments(prefixBytes, segs, "x".repeat(longest));
    const folder = fit.length === 0 ? "" : `${fit.join("/")}/`;
    finalFolders.add(folder);
    list.forEach((x, i) => {
      placements.push({
        index: x.file.index,
        folder,
        rel: `${folder}${names[i] as string}`,
      });
    });
  }
  let coverTaken = false;
  for (const f of files) {
    if (f.kind !== "cover") continue;
    if (finalFolders.size !== 1) {
      rejections.push({ index: f.index, code: "ambiguous_cover" });
      continue;
    }
    if (coverTaken) {
      rejections.push({ index: f.index, code: "duplicate_cover" });
      continue;
    }
    coverTaken = true;
    const folder = [...finalFolders][0] as string;
    placements.push({ index: f.index, folder, rel: `${folder}cover${extensionOf(f.name)}` });
  }
  placements.sort((x, y) => x.index - y.index);
  return { placements, rejections };
}

/**
 * Music: tags decide, hints fill gaps. Files group by album tag (else the album hint, else
 * `unknown`); each group's folder is `<AlbumArtist>/<Album>/` using the scanner's own album-artist
 * rules (`mergeAlbum`).
 */
export async function planMusic(
  files: readonly PlanFile[],
  hints: Hints,
  lookup: Lookup,
  prefixBytes = 0,
): Promise<Plan> {
  const audio = files.filter((f) => f.kind === "audio");
  const groups = new Map<string, PlanFile[]>();
  for (const f of audio) {
    const album = clean(f.tags?.album) ?? clean(hints.album);
    const key = album ? normName(album) : "\u0000unknown";
    const list = groups.get(key);
    if (list) list.push(f);
    else groups.set(key, [f]);
  }
  const placements: Placement[] = [];
  const rejections: Rejection[] = [];
  const folderOf = new Map<string, string>();
  const groupFolders: string[] = [];
  for (const [key, list] of groups) {
    const rec = mergeAlbum(
      list.map((f) => ({ rel: f.name, tags: f.tags as TrackTags, discFolder: null })),
      { artist: clean(hints.artist) ?? null, title: clean(hints.album) ?? null, year: null },
    );
    const artistName = rec.albumArtist.name || UNKNOWN_ARTIST;
    const albumName = rec.title || UNKNOWN_ALBUM;
    const artistSeg = reuseFolder(sanitizeSegment(artistName), await lookup(""));
    const albumSeg = reuseFolder(sanitizeSegment(albumName), await lookup(`${artistSeg}/`));
    const names = dedupeNames(list.map((f) => sanitizeFileName(f.name)));
    const longest = names.reduce((n, s) => Math.max(n, bytes(s)), 16);
    const fit = fitSegments(prefixBytes, [artistSeg, albumSeg], "x".repeat(longest));
    const folder = `${fit.join("/")}/`;
    folderOf.set(key, folder);
    if (!groupFolders.includes(folder)) groupFolders.push(folder);
    list.forEach((f, i) => {
      placements.push({ index: f.index, folder, rel: `${folder}${names[i] as string}` });
    });
  }
  const taken = new Set<string>();
  for (const f of files) {
    if (f.kind !== "cover") continue;
    if (groupFolders.length !== 1) {
      rejections.push({ index: f.index, code: "ambiguous_cover" });
      continue;
    }
    const folder = groupFolders[0] as string;
    if (taken.has(folder)) {
      rejections.push({ index: f.index, code: "duplicate_cover" });
      continue;
    }
    taken.add(folder);
    placements.push({ index: f.index, folder, rel: `${folder}cover${extensionOf(f.name)}` });
  }
  placements.sort((x, y) => x.index - y.index);
  return { placements, rejections };
}
