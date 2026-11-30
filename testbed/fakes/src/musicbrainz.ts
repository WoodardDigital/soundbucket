import type { IncomingMessage, ServerResponse } from "node:http";
import type { Album, Artist, Catalog } from "./catalog.ts";
import { artistOf, norm } from "./catalog.ts";
import { notFound, sendBuffer, sendJson } from "./http.ts";

const MB_PREFIX = "/musicbrainz/ws/2";
const CAA_PREFIX = "/coverart";

const genreList = (genres: string[]) =>
  genres.map((name, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    name,
    count: 10 - i,
  }));

const credit = (a: Artist) => [
  { name: a.name, joinphrase: "", artist: { id: a.mbid, name: a.name, "sort-name": a.sortName } },
];

/** Value of a `field:"..."` clause in a Lucene query, with `\x` escapes undone. */
export function luceneField(query: string, field: string): string | null {
  const m = new RegExp(`${field}:"((?:[^"\\\\]|\\\\.)*)"`).exec(query);
  return m ? (m[1] as string).replace(/\\(.)/g, "$1") : null;
}

export class MusicBrainzFake {
  private readonly cat: Catalog;
  private readonly covers: Map<string, Buffer>;

  /** `covers` is keyed by release-group MBID. */
  constructor(cat: Catalog, covers: Map<string, Buffer>) {
    this.cat = cat;
    this.covers = covers;
  }

  private releaseJson(a: Album) {
    const artist = artistOf(this.cat, a);
    return {
      id: a.releaseMbid,
      title: a.title,
      status: "Official",
      date: `${a.year}-05-01`,
      country: "XW",
      "artist-credit": credit(artist),
      "track-count": a.tracks.length,
      media: [{ position: 1, format: "Digital Media", "track-count": a.tracks.length }],
      "release-group": { id: a.mbid, title: a.title, "primary-type": a.type },
    };
  }

  private artistGenres(artist: Artist) {
    const counts = new Map<string, number>();
    for (const a of this.cat.albums.filter((x) => x.artistMbid === artist.mbid)) {
      a.genres.forEach((g, i) => counts.set(g, (counts.get(g) ?? 0) + 10 - i));
    }
    return [...counts].map(([name, count], i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      name,
      count,
    }));
  }

  /** Returns true when the path was one of ours. */
  handle(req: IncomingMessage, res: ServerResponse, path: string, q: URLSearchParams): boolean {
    if (path.startsWith(`${MB_PREFIX}/`)) {
      this.mb(res, path.slice(MB_PREFIX.length + 1), q);
      return true;
    }
    if (path.startsWith(`${CAA_PREFIX}/`)) {
      this.caa(req, res, path.slice(CAA_PREFIX.length + 1));
      return true;
    }
    return false;
  }

  private mb(res: ServerResponse, rest: string, q: URLSearchParams): void {
    const [kind, id, ...extra] = rest.split("/");
    if (extra.length > 0) return notFound(res);
    if (kind === "release" && !id) {
      const query = q.get("query") ?? "";
      const title = luceneField(query, "release");
      const artist = luceneField(query, "artist");
      const hits = title
        ? this.cat.albums.filter(
            (a) =>
              norm(a.title) === norm(title) &&
              (artist === null || norm(artistOf(this.cat, a).name) === norm(artist)),
          )
        : [];
      const limit = Math.max(1, Number(q.get("limit") ?? 25) || 25);
      const releases = hits.slice(0, limit).map((a) => ({ ...this.releaseJson(a), score: 100 }));
      return sendJson(res, 200, {
        created: new Date().toISOString(),
        count: hits.length,
        offset: 0,
        releases,
      });
    }
    if (kind === "release" && id) {
      const a = this.cat.albums.find((x) => x.releaseMbid === id);
      return a
        ? sendJson(res, 200, this.releaseJson(a))
        : sendJson(res, 404, { error: "Not Found" });
    }
    if (kind === "release-group" && id) {
      const a = this.cat.albums.find((x) => x.mbid === id);
      if (!a) return sendJson(res, 404, { error: "Not Found" });
      return sendJson(res, 200, {
        id: a.mbid,
        title: a.title,
        "primary-type": a.type,
        "secondary-types": [],
        "first-release-date": `${a.year}-05-01`,
        "artist-credit": credit(artistOf(this.cat, a)),
        genres: genreList(a.genres),
      });
    }
    if (kind === "artist" && id) {
      const a = this.cat.artists.find((x) => x.mbid === id);
      if (!a) return sendJson(res, 404, { error: "Not Found" });
      return sendJson(res, 200, {
        id: a.mbid,
        name: a.name,
        "sort-name": a.sortName,
        type: "Group",
        genres: this.artistGenres(a),
      });
    }
    return notFound(res);
  }

  private caa(req: IncomingMessage, res: ServerResponse, rest: string): void {
    const m = /^(release|release-group)\/([^/]+)\/front(?:-(?:250|500|1200))?$/.exec(rest);
    if (!m) return notFound(res);
    const [, kind, id] = m;
    const album = this.cat.albums.find((a) => (kind === "release" ? a.releaseMbid : a.mbid) === id);
    const jpeg = album ? this.covers.get(album.mbid) : undefined;
    if (!jpeg) return notFound(res);
    sendBuffer(req, res, 200, jpeg, "image/jpeg", { "cache-control": "public, max-age=3600" });
  }
}
