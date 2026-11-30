import type { AlbumDetail, PlaylistDetail, TrackSummary } from "@soundbucket/api";

export function track(over: Partial<TrackSummary> & { id: string }): TrackSummary {
  return {
    albumId: "alb1",
    albumTitle: "Album One",
    libraryId: "l1",
    disc: 1,
    number: 1,
    title: `Title ${over.id}`,
    artists: [{ id: "ar1", name: "Artist" }],
    albumArtist: { id: "ar1", name: "Artist" },
    durationMs: 200_000,
    size: 1000,
    mime: "audio/mpeg",
    coverHash: "h1",
    canDownload: true,
    ...over,
  };
}

export function album(
  id: string,
  tracks: TrackSummary[],
  over: Partial<AlbumDetail> = {},
): AlbumDetail {
  return {
    kind: "album",
    id,
    libraryId: "l1",
    title: `Album ${id}`,
    albumArtist: { id: "ar1", name: "Artist" },
    year: 2000,
    type: "album",
    trackCount: tracks.length,
    durationMs: tracks.reduce((s, t) => s + t.durationMs, 0),
    coverHash: "h1",
    addedAt: 1,
    discCount: 1,
    sizeBytes: tracks.reduce((s, t) => s + t.size, 0),
    canDownload: true,
    genres: [],
    tracks,
    ...over,
  };
}

export function playlist(
  id: string,
  tracks: TrackSummary[],
  over: Partial<PlaylistDetail> = {},
): PlaylistDetail {
  return {
    id,
    name: `Playlist ${id}`,
    trackCount: tracks.length,
    durationMs: tracks.reduce((s, t) => s + t.durationMs, 0),
    updatedAt: 100,
    createdAt: 50,
    unavailableCount: 0,
    unavailableIds: [],
    tracks,
    ...over,
  };
}
