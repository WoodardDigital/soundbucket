import type { IncomingMessage, ServerResponse } from "node:http";
import type { Catalog, Podcast, PodcastEpisode } from "./catalog.ts";
import { notFound, sendBuffer, sendJson, serveRanged } from "./http.ts";
import { makeMp3 } from "./media.ts";

interface PodcastState {
  podcast: Podcast;
  episodes: PodcastEpisode[];
  /** Last-Modified (whole seconds) and a counter that changes the ETag. */
  modified: number;
  revision: number;
}

const xml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const hms = (s: number): string => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

export class PodcastFake {
  private readonly cat: Catalog;
  private readonly publicBase: () => string;
  private readonly covers: Map<string, Buffer>;
  state = new Map<string, PodcastState>();
  private mp3 = new Map<string, Promise<Buffer>>();
  private counter = 0;

  /** `covers` is keyed by podcast id. `publicBase` is read per request (tests learn their port late). */
  constructor(cat: Catalog, publicBase: () => string, covers: Map<string, Buffer>) {
    this.cat = cat;
    this.publicBase = publicBase;
    this.covers = covers;
    this.reset();
  }

  reset(): void {
    this.state.clear();
    this.mp3.clear();
    this.counter = 0;
    for (const p of this.cat.podcasts) {
      const episodes = [...p.episodes].sort(
        (a, b) => Date.parse(b.pubDate) - Date.parse(a.pubDate),
      );
      const newest = episodes[0] ? Date.parse(episodes[0].pubDate) : 0;
      this.state.set(p.id, {
        podcast: p,
        episodes,
        modified: Math.floor(newest / 1000) * 1000,
        revision: 0,
      });
    }
  }

  newEpisode(id: string, opts: { title?: string; seconds?: number }): PodcastEpisode | null {
    const st = this.state.get(id);
    if (!st) return null;
    this.counter++;
    const now = Math.floor(Date.now() / 1000) * 1000;
    const ep: PodcastEpisode = {
      guid: `new-${now.toString(36)}-${this.counter}`,
      title: opts.title?.trim() || `New episode ${this.counter}`,
      pubDate: new Date(now).toISOString(),
      seconds: opts.seconds && opts.seconds > 0 ? Math.min(Math.round(opts.seconds), 120) : 10,
    };
    st.episodes.unshift(ep);
    st.modified = Math.max(now, st.modified + 1000);
    st.revision++;
    return ep;
  }

  private media(p: Podcast, ep: PodcastEpisode): Promise<Buffer> {
    const key = `${p.id}/${ep.guid}`;
    let m = this.mp3.get(key);
    if (!m) {
      m = makeMp3({
        seconds: ep.seconds,
        frequency: 330 + (this.cat.podcasts.indexOf(p) % 5) * 60,
        tags: { title: ep.title, artist: p.author, album: p.title },
      });
      this.mp3.set(key, m);
      m.catch(() => this.mp3.delete(key));
    }
    return m;
  }

  /** Generate every episode file now (best effort), so the first request is fast. */
  async warm(): Promise<void> {
    await Promise.allSettled(
      [...this.state.values()].flatMap((s) => s.episodes.map((e) => this.media(s.podcast, e))),
    );
  }

  itunes(q: URLSearchParams) {
    const term = (q.get("term") ?? "").trim().toLowerCase();
    const limit = Math.max(1, Math.min(Number(q.get("limit") ?? 50) || 50, 200));
    const base = this.publicBase();
    const hits = [...this.state.values()].filter(
      (s) =>
        s.podcast.title.toLowerCase().includes(term) ||
        s.podcast.author.toLowerCase().includes(term),
    );
    const results = hits.slice(0, limit).map((s) => ({
      wrapperType: "track",
      kind: "podcast",
      collectionId: s.podcast.itunesId,
      trackId: s.podcast.itunesId,
      collectionName: s.podcast.title,
      trackName: s.podcast.title,
      artistName: s.podcast.author,
      feedUrl: `${base}/feeds/${s.podcast.id}.xml`,
      trackCount: s.episodes.length,
      artworkUrl600: `${base}/feeds/${s.podcast.id}/cover.jpg`,
      country: q.get("country") ?? "USA",
      primaryGenreName: "Fiction",
    }));
    return { resultCount: results.length, results };
  }

  private async feedXml(st: PodcastState): Promise<string> {
    const base = this.publicBase();
    const p = st.podcast;
    const items = await Promise.all(
      st.episodes.map(async (ep) => {
        const bytes = (await this.media(p, ep)).length;
        return `    <item>
      <title>${xml(ep.title)}</title>
      <description>${xml(`${ep.title}, an episode of ${p.title}.`)}</description>
      <guid isPermaLink="false">${xml(ep.guid)}</guid>
      <pubDate>${new Date(ep.pubDate).toUTCString()}</pubDate>
      <itunes:duration>${hms(ep.seconds)}</itunes:duration>
      <itunes:explicit>false</itunes:explicit>
      <enclosure url="${xml(`${base}/media/${p.id}/${encodeURIComponent(ep.guid)}.mp3`)}" type="audio/mpeg" length="${bytes}"/>
    </item>`;
      }),
    );
    return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>${xml(p.title)}</title>
    <link>${xml(`${base}/feeds/${p.id}`)}</link>
    <language>en</language>
    <description>${xml(p.description)}</description>
    <itunes:author>${xml(p.author)}</itunes:author>
    <itunes:explicit>false</itunes:explicit>
    <itunes:image href="${xml(`${base}/feeds/${p.id}/cover.jpg`)}"/>
${items.join("\n")}
  </channel>
</rss>
`;
  }

  /** Returns true when the path was one of ours. */
  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    q: URLSearchParams,
  ): Promise<boolean> {
    if (path === "/itunes/search") {
      sendJson(res, 200, this.itunes(q));
      return true;
    }
    let m = /^\/feeds\/([^/]+)\.xml$/.exec(path);
    if (m) {
      const st = this.state.get(m[1] as string);
      if (!st) return (notFound(res), true);
      const etag = `"${st.podcast.id}-${st.episodes.length}-${st.revision}"`;
      const lastModified = new Date(st.modified).toUTCString();
      const headers = { etag, "last-modified": lastModified, "cache-control": "no-cache" };
      const inm = req.headers["if-none-match"];
      const ims = req.headers["if-modified-since"];
      const fresh = inm
        ? inm
            .split(",")
            .some((t) => t.trim() === etag || t.trim() === `W/${etag}` || t.trim() === "*")
        : ims
          ? Date.parse(ims) >= st.modified
          : false;
      if (fresh) {
        res.writeHead(304, headers);
        res.end();
        return true;
      }
      sendBuffer(
        req,
        res,
        200,
        await this.feedXml(st),
        "application/rss+xml; charset=utf-8",
        headers,
      );
      return true;
    }
    m = /^\/feeds\/([^/]+)\/cover\.jpg$/.exec(path);
    if (m) {
      const jpeg = this.covers.get(m[1] as string);
      if (!jpeg) return (notFound(res), true);
      sendBuffer(req, res, 200, jpeg, "image/jpeg", { "cache-control": "public, max-age=3600" });
      return true;
    }
    m = /^\/media\/([^/]+)\/([^/]+)\.mp3$/.exec(path);
    if (m) {
      const st = this.state.get(m[1] as string);
      let guid: string;
      try {
        guid = decodeURIComponent(m[2] as string);
      } catch {
        return (notFound(res), true);
      }
      const ep = st?.episodes.find((e) => e.guid === guid);
      if (!st || !ep) return (notFound(res), true);
      serveRanged(req, res, await this.media(st.podcast, ep), "audio/mpeg");
      return true;
    }
    return false;
  }
}
