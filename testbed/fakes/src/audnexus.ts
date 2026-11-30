import type { IncomingMessage, ServerResponse } from "node:http";
import type { Audiobook, Catalog } from "./catalog.ts";
import { notFound, sendJson } from "./http.ts";

/** `GET /audnexus/books/<asin>?region=`: the fields `fillFromAudnexus` reads, plus realistic extras. */
export function audnexusBook(b: Audiobook, region: string) {
  return {
    asin: b.asin,
    title: b.title,
    subtitle: null,
    authors: [{ asin: `B0AUTH${b.asin.slice(-4)}`, name: b.author }],
    narrators: [{ name: b.narrator }],
    summary: `<p>${b.summary}</p>`,
    description: b.summary,
    releaseDate: `${b.year ?? 2020}-03-14T00:00:00.000Z`,
    language: "english",
    publisherName: "Fictional Audio House",
    runtimeLengthMin: Math.max(1, Math.round(b.seconds / 60)),
    region,
    formatType: "unabridged",
    isAdult: false,
    ...(b.series
      ? {
          seriesPrimary: {
            asin: `B0SER${b.asin.slice(-4)}`,
            name: b.series.name,
            position: b.series.position,
          },
        }
      : {}),
  };
}

export function handleAudnexus(
  _req: IncomingMessage,
  res: ServerResponse,
  path: string,
  q: URLSearchParams,
  cat: Catalog,
): boolean {
  const m = /^\/audnexus\/books\/([^/]+)$/.exec(path);
  if (!m) return false;
  const asin = decodeURIComponent(m[1] as string);
  const book = cat.audiobooks.find((b) => b.asin === asin);
  if (!book) {
    notFound(res);
    return true;
  }
  sendJson(res, 200, audnexusBook(book, q.get("region") ?? "us"));
  return true;
}
