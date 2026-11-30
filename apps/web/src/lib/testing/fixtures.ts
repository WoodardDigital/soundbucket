import type { ItemDetail } from "@soundbucket/api";

export function detail(over: Partial<ItemDetail> & { fileSizes?: number[] } = {}): ItemDetail {
  const sizes = over.fileSizes ?? [3000];
  let offset = 0;
  const files = sizes.map((size, i) => {
    const f = {
      id: `f${i}`,
      idx: i,
      offsetMs: offset,
      durationMs: 60_000,
      size,
      mime: "audio/mpeg",
      codec: "mp3",
      bitrate: 64000,
      downloadPath: `/api/items/${over.id ?? "b1"}/files/f${i}/download`,
    };
    offset += 60_000;
    return f;
  });
  const { fileSizes: _ignored, ...rest } = over;
  return {
    id: "b1",
    libraryId: "l1",
    kind: "book",
    title: "Pride and Prejudice",
    subtitle: null,
    authors: [{ id: "a1", name: "Jane Austen" }],
    narrators: [],
    series: [],
    durationMs: offset,
    coverHash: "abc",
    addedAt: 1,
    progress: null,
    description: null,
    publishYear: null,
    language: null,
    isbn: null,
    asin: null,
    files,
    chapters: [],
    bookmarks: [],
    canDownload: true,
    ...rest,
  };
}
