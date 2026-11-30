/** Pure helpers for classifying bucket keys. Keys passed in are relative to the library prefix. */

export const AUDIO_EXTENSIONS = [".m4b", ".m4a", ".mp3", ".ogg", ".oga", ".opus", ".flac", ".aac"];
export const IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp"];
/** Cover basenames in order of preference. */
export const COVER_NAMES = ["cover", "folder", "front", "poster"];
const IGNORED_FILES = new Set(["thumbs.db", "desktop.ini"]);

export const MUSIC_AUDIO_EXTENSIONS = [
  ".mp3",
  ".m4a",
  ".aac",
  ".flac",
  ".ogg",
  ".oga",
  ".opus",
  ".wav",
];
/** Music cover basenames in order of preference. */
export const MUSIC_COVER_NAMES = ["cover", "folder", "front", "albumart"];

export type KeyKind = "audio" | "cover" | "ignored" | "other";

export const basename = (rel: string): string => rel.slice(rel.lastIndexOf("/") + 1);
export const dirname = (rel: string): string => {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
};

export function extensionOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i <= 0 ? "" : name.slice(i).toLowerCase();
}

export function stripExtension(name: string): string {
  const i = name.lastIndexOf(".");
  return i <= 0 ? name : name.slice(0, i);
}

export function classifyKey(rel: string, library: "book" | "music" = "book"): KeyKind {
  if (rel === "" || rel.endsWith("/")) return "ignored";
  const segments = rel.split("/");
  if (segments.some((s) => s.startsWith(".") || s === "@eaDir")) return "ignored";
  const name = segments[segments.length - 1] ?? "";
  if (IGNORED_FILES.has(name.toLowerCase())) return "ignored";
  const ext = extensionOf(name);
  if (library === "music") {
    if (MUSIC_AUDIO_EXTENSIONS.includes(ext)) return "audio";
    const base = stripExtension(name).toLowerCase();
    // Windows Media Player leftovers: AlbumArt_{GUID}_Large.jpg, AlbumArtSmall.jpg, ...
    if (base.startsWith("albumart_") || base.endsWith("small")) return "ignored";
    if (IMAGE_EXTENSIONS.includes(ext) && MUSIC_COVER_NAMES.includes(base)) return "cover";
    return "other";
  }
  if (AUDIO_EXTENSIONS.includes(ext)) return "audio";
  if (IMAGE_EXTENSIONS.includes(ext) && COVER_NAMES.includes(stripExtension(name).toLowerCase())) {
    return "cover";
  }
  return "other";
}

export function mimeForKey(rel: string): string {
  switch (extensionOf(rel)) {
    case ".m4b":
    case ".m4a":
      return "audio/mp4";
    case ".mp3":
      return "audio/mpeg";
    case ".ogg":
    case ".oga":
    case ".opus":
      return "audio/ogg";
    case ".flac":
      return "audio/flac";
    case ".aac":
      return "audio/aac";
    case ".wav":
      return "audio/wav";
    default:
      return "application/octet-stream";
  }
}

/** Compare strings so that digit runs compare numerically (`Part 2` before `Part 10`). */
export function naturalCompare(a: string, b: string): number {
  const re = /(\d+)|(\D+)/g;
  const pa = a.match(re) ?? [];
  const pb = b.match(re) ?? [];
  const n = Math.min(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] as string;
    const y = pb[i] as string;
    const xd = /^\d/.test(x);
    const yd = /^\d/.test(y);
    if (xd && yd) {
      const d = BigInt(x) - BigInt(y);
      if (d !== 0n) return d < 0n ? -1 : 1;
      if (x.length !== y.length) return x.length - y.length;
    } else {
      const c = x.localeCompare(y, "en", { sensitivity: "base" });
      if (c !== 0) return c;
      if (x !== y) return x < y ? -1 : 1;
    }
  }
  return pa.length - pb.length;
}

/** ETag as returned by S3 listings, without the surrounding quotes. */
export function normalizeEtag(etag: string | undefined | null): string | null {
  if (!etag) return null;
  return etag.replace(/^W\//, "").replace(/^"+|"+$/g, "") || null;
}
