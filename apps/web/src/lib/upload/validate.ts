/** Client-side upload checks mirroring PHASE5-SPEC 5a.5. The server stays authoritative. */
import { compactBytes } from "./format";

export type Kind = "book" | "music";
export const AUDIO_EXT: Record<Kind, readonly string[]> = {
  book: [".m4b", ".m4a", ".mp3", ".ogg", ".oga", ".opus", ".flac", ".aac"],
  music: [".mp3", ".m4a", ".aac", ".flac", ".ogg", ".oga", ".opus", ".wav"],
};
export const COVER_EXT: readonly string[] = [".jpg", ".jpeg", ".png", ".webp"];
/** Server default (`SB_UPLOAD_MAX_COVER_BYTES`); `me` doesn't carry it. */
export const DEFAULT_MAX_COVER_BYTES = 10 * 1024 * 1024;

export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i).toLowerCase();
}
export function isCover(name: string): boolean {
  return COVER_EXT.includes(extOf(name));
}
/** The `accept` attribute for a kind's file input. */
export function acceptFor(kind: Kind): string {
  return [...AUDIO_EXT[kind], ...COVER_EXT].join(",");
}

export type Limits = {
  maxFileBytes: number;
  maxFiles: number;
  maxCoverBytes?: number;
  /** Bytes still free, or `null` when the user has no storage limit. */
  allowanceBytes: number | null;
};
export type Validation = { perFile: (string | null)[]; general: string | null; ok: boolean };

export function validateFiles(
  kind: Kind,
  files: readonly { name: string; size: number }[],
  limits: Limits,
): Validation {
  const maxCover = limits.maxCoverBytes ?? DEFAULT_MAX_COVER_BYTES;
  let general: string | null = null;
  let seenCover = false;
  const perFile = files.map((f) => {
    if (f.size <= 0) return "This file is empty";
    if (isCover(f.name)) {
      if (seenCover) return "Only one cover image per upload";
      seenCover = true;
      if (f.size > maxCover) return `Too large: limit is ${compactBytes(maxCover)}`;
      return null;
    }
    if (!AUDIO_EXT[kind].includes(extOf(f.name))) {
      return kind === "book" ? "Not an audiobook file type" : "Not a music file type";
    }
    if (f.size > limits.maxFileBytes) {
      return `Too large: limit is ${compactBytes(limits.maxFileBytes)}`;
    }
    return null;
  });
  if (files.length > limits.maxFiles) {
    general = `Too many files: the limit is ${limits.maxFiles} per upload.`;
  } else if (limits.allowanceBytes !== null) {
    const total = files.reduce((s, f) => s + f.size, 0);
    if (total > limits.allowanceBytes) {
      general = `Not enough storage allowance: these files need ${compactBytes(total)} and you have ${compactBytes(limits.allowanceBytes)} free.`;
    }
  }
  const ok = general === null && perFile.every((p) => p === null) && files.length > 0;
  return { perFile, general, ok };
}
