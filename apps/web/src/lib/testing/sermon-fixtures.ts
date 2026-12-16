import type { SermonDetail, SermonSummary } from "@soundbucket/api";

export function sermon(over: Partial<SermonSummary> = {}): SermonSummary {
  return {
    id: "s1",
    libraryId: "l1",
    title: "Faith Alone",
    preacher: { id: "p1", name: "Pastor Example" },
    series: null,
    preachedOn: "1985-03-10",
    durationMs: 2_400_000,
    coverUrl: null,
    coverHash: null,
    progress: null,
    addedAt: 100,
    ...over,
  };
}

export function sermonDetail(over: Partial<SermonDetail> = {}): SermonDetail {
  return {
    ...sermon(),
    canDownload: true,
    files: [
      {
        id: "f1",
        idx: 0,
        offsetMs: 0,
        durationMs: 2_400_000,
        size: 30_000_000,
        mime: "audio/mpeg",
        codec: "mp3",
        bitrate: null,
        downloadPath: "/api/items/s1/files/f1/download",
      },
    ],
    ...over,
  };
}

export const facets = {
  preachers: [
    { id: "p1", name: "Pastor Example", count: 3 },
    { id: "p2", name: "Teacher Sample", count: 1 },
  ],
  series: [{ id: "r1", name: "Romans", preacherId: "p1", count: 2 }],
};
