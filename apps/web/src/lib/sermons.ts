import type { ItemDetail, SermonDetail, SermonSummary } from "@soundbucket/api";
import { session } from "./auth/session.svelte";
import { progressStore } from "./progress.svelte";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `1985-03-10` reads "Mar 10, 1985", `1985-03` "Mar 1985", `1985` "1985"; anything else is null. */
export function formatPreached(v: string | null | undefined): string | null {
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(v ?? "");
  if (!m) return null;
  const month = m[2] ? MONTHS[Number(m[2]) - 1] : undefined;
  if (m[2] && !month) return m[1] ?? null;
  if (!month) return m[1] ?? null;
  return m[3] ? `${month} ${Number(m[3])}, ${m[1]}` : `${month} ${m[1]}`;
}

/** `Preacher · Series` (either part may be missing). */
export function sermonByline(s: Pick<SermonSummary, "preacher" | "series">): string {
  return [s.preacher?.name, s.series?.name].filter(Boolean).join(" · ");
}

/** `Series name · Part 3` / `Series name` / "" */
export function seriesLine(s: Pick<SermonSummary, "series">): string {
  if (!s.series) return "";
  return s.series.position === null
    ? s.series.name
    : `${s.series.name} · Part ${s.series.position}`;
}

/** Feed the shared progress store (books, episodes and sermons share it) from sermon summaries. */
export function applySermonProgress(items: Pick<SermonSummary, "id" | "progress">[]): void {
  for (const it of items) {
    if (!it.progress) continue;
    progressStore.apply(it.id, {
      positionMs: it.progress.positionMs,
      durationMs: it.progress.durationMs,
      isFinished: it.progress.played,
      clientUpdatedAt: it.progress.updatedAt,
    });
  }
}

/** Percent listened, from the freshest known progress. */
export function sermonPct(s: Pick<SermonSummary, "id" | "progress">): number {
  return progressStore.percent(
    s.id,
    s.progress
      ? {
          positionMs: s.progress.positionMs,
          durationMs: s.progress.durationMs,
          isFinished: s.progress.played,
          updatedAt: s.progress.updatedAt,
        }
      : null,
  );
}

export function sermonPlayed(s: Pick<SermonSummary, "id" | "progress">): boolean {
  return progressStore.get(s.id)?.isFinished ?? s.progress?.played ?? false;
}

/** Is this a sermons library? Read from the account's library list, which is kept for offline use. */
export const isSermonLibrary = (libraryId: string): boolean =>
  session.sermonLibraries.some((l) => l.id === libraryId);

/**
 * A sermon as the book-shaped item the player and the downloads manager take (playback, streaming,
 * downloads and progress writes all reuse the book machinery). The preacher is the author.
 */
export function sermonAsItem(d: SermonDetail): ItemDetail {
  const year = d.preachedOn ? Number(d.preachedOn.slice(0, 4)) : null;
  return {
    id: d.id,
    libraryId: d.libraryId,
    kind: "book",
    title: d.title,
    subtitle: null,
    authors: d.preacher ? [d.preacher] : [],
    narrators: [],
    series: d.series
      ? [
          {
            id: d.series.id,
            name: d.series.name,
            sequence: d.series.position === null ? null : String(d.series.position),
          },
        ]
      : [],
    durationMs: d.durationMs ?? d.files.reduce((n, f) => n + f.durationMs, 0),
    coverHash: d.coverHash ?? null,
    addedAt: d.addedAt,
    publishYear: year !== null && Number.isFinite(year) ? year : null,
    preachedOn: d.preachedOn,
    progress: d.progress
      ? {
          positionMs: d.progress.positionMs,
          durationMs: d.progress.durationMs,
          isFinished: d.progress.played,
          updatedAt: d.progress.updatedAt,
        }
      : null,
    description: null,
    language: null,
    isbn: null,
    asin: null,
    files: d.files,
    chapters: [],
    bookmarks: [],
    canDownload: d.canDownload,
  };
}

/** The reverse, for a downloaded snapshot shown offline (the date preached is down to its year). */
export function itemAsSermon(d: ItemDetail): SermonDetail {
  const s = d.series[0];
  const seq = s?.sequence === null || s?.sequence === undefined ? Number.NaN : Number(s.sequence);
  return {
    id: d.id,
    libraryId: d.libraryId,
    title: d.title,
    preacher: d.authors[0] ?? null,
    series: s ? { id: s.id, name: s.name, position: Number.isFinite(seq) ? seq : null } : null,
    preachedOn: d.preachedOn ?? (d.publishYear ? String(d.publishYear) : null),
    durationMs: d.durationMs || null,
    coverUrl: null,
    coverHash: d.coverHash,
    progress: d.progress
      ? {
          positionMs: d.progress.positionMs,
          durationMs: d.progress.durationMs,
          played: d.progress.isFinished,
          updatedAt: d.progress.updatedAt,
        }
      : null,
    addedAt: d.addedAt,
    canDownload: d.canDownload,
    files: d.files,
  };
}
