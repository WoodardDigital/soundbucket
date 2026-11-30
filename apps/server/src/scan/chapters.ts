import type { ProbeChapter } from "./probe.js";

export interface ChapterFileInput {
  offsetMs: number;
  durationMs: number;
  chapters: ProbeChapter[];
  /** The file's `title` tag. */
  titleTag: string | null;
  /** Basename without extension. */
  baseName: string;
}

export interface BuiltChapter {
  startMs: number;
  endMs: number;
  title: string;
}

/** `01 - Intro`, `01. Intro`, `Track 01 Intro` become `Intro`. */
export function stripTrackNumber(name: string): string {
  const s = name.replace(/^(?:track\s*)?\d+\s*[-._)\]]*\s+/i, "").trim();
  return s || name.trim();
}

/** Book-global chapters from per-file ffprobe chapters. Pure. */
export function buildChapters(files: ChapterFileInput[], bookDurationMs: number): BuiltChapter[] {
  const raw: BuiltChapter[] = [];
  let n = 0;
  for (const f of files) {
    if (f.chapters.length >= 2) {
      for (const c of f.chapters) {
        n++;
        raw.push({
          startMs: f.offsetMs + c.startMs,
          endMs: f.offsetMs + c.endMs,
          title: c.title ?? `Chapter ${n}`,
        });
      }
    } else if (files.length > 1 || f.chapters.length === 1) {
      n++;
      raw.push({
        startMs: f.offsetMs,
        endMs: f.offsetMs + f.durationMs,
        title: f.titleTag?.trim() || stripTrackNumber(f.baseName),
      });
    }
  }
  // A single-file book without chapters has none (the PWA shows a seek bar only).
  const sorted = raw.sort((a, b) => a.startMs - b.startMs);
  const out: BuiltChapter[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const c = sorted[i] as BuiltChapter;
    const next = sorted[i + 1];
    const start = Math.max(0, Math.min(c.startMs, bookDurationMs));
    let end = Math.min(c.endMs, bookDurationMs);
    if (next) end = Math.min(end, next.startMs);
    if (!next) end = Math.min(end, bookDurationMs);
    if (end <= start) continue;
    out.push({ startMs: start, endMs: end, title: c.title });
  }
  return out;
}
