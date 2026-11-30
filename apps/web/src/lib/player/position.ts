/** Mapping between the single book position (ms) and files/chapters. Pure. */

export interface FileSpan {
  idx: number;
  offsetMs: number;
  durationMs: number;
}
export interface ChapterSpan {
  idx: number;
  startMs: number;
  endMs: number;
  title: string;
}

/** Which file holds `bookMs`, and the offset inside it. Clamps to the first/last file. */
export function mapPosition(
  files: FileSpan[],
  bookMs: number,
): { fileIdx: number; offsetMs: number } {
  if (files.length === 0) return { fileIdx: 0, offsetMs: 0 };
  const sorted = files;
  const ms = Math.max(0, bookMs);
  for (let i = sorted.length - 1; i >= 0; i--) {
    const f = sorted[i] as FileSpan;
    if (ms >= f.offsetMs) {
      const off = ms - f.offsetMs;
      // past the end of the last file: clamp to its end
      if (i === sorted.length - 1) return { fileIdx: i, offsetMs: Math.min(off, f.durationMs) };
      return { fileIdx: i, offsetMs: off };
    }
  }
  return { fileIdx: 0, offsetMs: 0 };
}

/** Book position of `currentTimeSec` inside file index `fileIdx`. */
export function bookPosition(files: FileSpan[], fileIdx: number, currentTimeSec: number): number {
  const f = files[fileIdx];
  if (!f) return 0;
  const t = Number.isFinite(currentTimeSec) ? Math.max(0, currentTimeSec) : 0;
  return f.offsetMs + Math.round(t * 1000);
}

/** Index into `chapters` for `bookMs`, or -1 when there are none. */
export function chapterIndexAt(chapters: ChapterSpan[], bookMs: number): number {
  if (chapters.length === 0) return -1;
  for (let i = chapters.length - 1; i >= 0; i--) {
    if (bookMs >= (chapters[i] as ChapterSpan).startMs) return i;
  }
  return 0;
}

export interface Scope {
  /** Position inside the current chapter (or book when no chapters). */
  positionMs: number;
  durationMs: number;
  startMs: number;
  endMs: number;
  title: string | null;
  /** 1-based chapter number, null when the book has no chapters. */
  number: number | null;
}

export function scopeAt(chapters: ChapterSpan[], bookMs: number, bookDurationMs: number): Scope {
  const i = chapterIndexAt(chapters, bookMs);
  if (i < 0) {
    return {
      positionMs: bookMs,
      durationMs: bookDurationMs,
      startMs: 0,
      endMs: bookDurationMs,
      title: null,
      number: null,
    };
  }
  const c = chapters[i] as ChapterSpan;
  const end = c.endMs > c.startMs ? c.endMs : bookDurationMs;
  return {
    positionMs: Math.max(0, bookMs - c.startMs),
    durationMs: Math.max(0, end - c.startMs),
    startMs: c.startMs,
    endMs: end,
    title: c.title,
    number: i + 1,
  };
}

/** Where "previous chapter" goes: restart the current one if more than 3 s in, else the one before. */
export function previousChapterStart(chapters: ChapterSpan[], bookMs: number): number {
  const i = chapterIndexAt(chapters, bookMs);
  if (i < 0) return 0;
  const cur = chapters[i] as ChapterSpan;
  if (bookMs - cur.startMs > 3000 || i === 0) return cur.startMs;
  return (chapters[i - 1] as ChapterSpan).startMs;
}

/** Start of the next chapter, or null at the last one. */
export function nextChapterStart(chapters: ChapterSpan[], bookMs: number): number | null {
  const i = chapterIndexAt(chapters, bookMs);
  if (i < 0 || i >= chapters.length - 1) return null;
  return (chapters[i + 1] as ChapterSpan).startMs;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export const FINISH_WINDOW_MS = 30_000;

/** A book is finished within 30 s of the end, or when the last file ended. */
export function isFinishedAt(
  positionMs: number,
  durationMs: number,
  lastFileEnded = false,
): boolean {
  if (lastFileEnded) return true;
  return durationMs > 0 && durationMs - positionMs <= FINISH_WINDOW_MS;
}
