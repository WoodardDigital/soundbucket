/** Builders: what each kind of row, page and player hands to the Share sheet. */
import type {
  EpisodeDetail,
  EpisodeSummary,
  ItemSummary,
  PlaylistDetail,
  SermonSummary,
  TrackSummary,
} from "@soundbucket/api";
import { artistsLine, authorsLine } from "../format";
import type { SpokenTarget } from "../player/spoken";
import { isSermonLibrary, sermonByline } from "../sermons";
import type { ShareTarget } from "./store.svelte";

export function trackShareTarget(t: TrackSummary): ShareTarget {
  return {
    kind: "track",
    id: t.id,
    title: t.title,
    subtitle: artistsLine(t.artists) || t.albumArtist.name || null,
    durationMs: t.durationMs,
    coverId: t.albumId,
    coverHash: t.coverHash,
  };
}

export function episodeShareTarget(
  ep: Pick<
    EpisodeSummary | EpisodeDetail,
    "id" | "title" | "podcastId" | "podcastTitle" | "durationMs" | "coverHash"
  >,
  showCoverHash?: string | null,
): ShareTarget {
  return {
    kind: "episode",
    id: ep.id,
    title: ep.title,
    subtitle: ep.podcastTitle || null,
    durationMs: ep.durationMs,
    coverId: ep.podcastId,
    coverHash: showCoverHash ?? ep.coverHash,
  };
}

/** An audiobook, or a sermon that the app holds in its book-shaped form (the player, the downloads). */
export function itemShareTarget(
  d: Pick<ItemSummary, "id" | "libraryId" | "title" | "authors" | "durationMs" | "coverHash">,
): ShareTarget {
  return {
    kind: isSermonLibrary(d.libraryId) ? "sermon" : "book",
    id: d.id,
    title: d.title,
    subtitle: authorsLine(d.authors) || null,
    durationMs: d.durationMs,
    coverId: d.id,
    coverHash: d.coverHash,
  };
}

export function sermonShareTarget(
  s: Pick<SermonSummary, "id" | "title" | "preacher" | "series" | "durationMs" | "coverHash">,
): ShareTarget {
  return {
    kind: "sermon",
    id: s.id,
    title: s.title,
    subtitle: sermonByline(s) || null,
    durationMs: s.durationMs,
    coverId: s.id,
    coverHash: s.coverHash ?? null,
  };
}

/** The loaded audiobook, sermon or episode of the main player. */
export function spokenShareTarget(t: SpokenTarget): ShareTarget {
  if (t.targetType === "episode") {
    return {
      kind: "episode",
      id: t.id,
      title: t.title,
      subtitle: t.subtitle || null,
      durationMs: t.durationMs > 0 ? t.durationMs : null,
      coverId: t.episode?.podcastId ?? t.showId ?? t.id,
      coverHash: t.episode?.coverHash ?? null,
    };
  }
  const book = t.book;
  return {
    kind: book && isSermonLibrary(book.libraryId) ? "sermon" : "book",
    id: t.id,
    title: t.title,
    subtitle: t.subtitle || null,
    durationMs: t.durationMs > 0 ? t.durationMs : null,
    coverId: t.id,
    coverHash: book?.coverHash ?? null,
  };
}

/**
 * A whole playlist (or Liked Songs, `id: "liked"`). `tracks` are the songs the page has loaded:
 * the longest one is only known when that is all of them.
 */
export function playlistShareTarget(
  d: Pick<PlaylistDetail, "id" | "name" | "coverAlbumId" | "coverHash">,
  tracks: readonly { durationMs: number }[],
  total: number,
): ShareTarget {
  return {
    kind: "playlist",
    id: d.id,
    title: d.name,
    subtitle: null,
    durationMs: null,
    coverId: d.coverAlbumId ?? "",
    coverHash: d.coverHash ?? null,
    playlist: {
      trackCount: total,
      longestMs: tracks.length >= total ? Math.max(0, ...tracks.map((t) => t.durationMs)) : null,
      liked: d.id === "liked",
    },
  };
}
