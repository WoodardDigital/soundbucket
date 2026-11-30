import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** A test sentinel: never a real key. */
export const FAKE_API_KEY = "sentinel-lidarr-api-key-0123456789abcdef";

export interface FakeAlbum {
  mbid: string;
  title: string;
  artist: string;
  artistMbid?: string;
  year?: number;
  type?: string;
  secondaryTypes?: string[];
  cover?: string | null;
  tracks?: number;
}

export interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingMessage["headers"];
  body: unknown;
  url: string;
}

interface InLidarr {
  id: number;
  mbid: string;
  monitored: boolean;
  trackFileCount: number;
  totalTrackCount: number;
}

export type Behaviour =
  | { kind: "slow"; ms: number }
  | { kind: "status"; code: number }
  | { kind: "malformed" }
  | { kind: "redirect"; to: string }
  | { kind: "oversize" }
  /** Do the work, then close the socket without answering (a timeout after the write). */
  | { kind: "drop-after" };

const json = (x: unknown) => JSON.stringify(x);

/**
 * In-process fake Lidarr v1 (PHASE7-SPEC 7a.13): the endpoints of 7a.2 with scripted behaviours and a
 * call log. Listens on 127.0.0.1:0; `url` is what `SB_LIDARR_URL` points at.
 */
export class FakeLidarr {
  readonly calls: Call[] = [];
  version = "2.9.6.4552";
  apiKey = FAKE_API_KEY;
  rootFolders = [{ id: 1, path: "/music", accessible: true }];
  qualityProfiles = [{ id: 1, name: "Any" }];
  metadataProfiles = [{ id: 1, name: "Standard" }];
  catalogue: FakeAlbum[] = [];
  held = new Map<string, InLidarr>();
  queue: {
    albumId: number;
    status: string;
    trackedDownloadState: string;
    size: number;
    sizeleft: number;
  }[] = [];
  history = new Map<number, { eventType: string; albumId: number; date: string }[]>();
  /** Behaviours consumed one per matching call: key is `METHOD /path` or `*` for any. */
  private scripted = new Map<string, Behaviour[]>();
  private nextId = 100;
  private server: Server | null = null;
  url = "";

  /** Every write the suite ever made (for the "no delete, no unmonitor" rule). */
  writes(): Call[] {
    return this.calls.filter((c) => c.method !== "GET");
  }

  script(key: string, ...b: Behaviour[]): void {
    this.scripted.set(key, [...(this.scripted.get(key) ?? []), ...b]);
  }

  hold(album: FakeAlbum, state: Partial<Omit<InLidarr, "mbid">> = {}): InLidarr {
    const h: InLidarr = {
      id: state.id ?? this.nextId++,
      mbid: album.mbid,
      monitored: state.monitored ?? true,
      trackFileCount: state.trackFileCount ?? 0,
      totalTrackCount: state.totalTrackCount ?? album.tracks ?? 10,
    };
    this.held.set(album.mbid, h);
    if (!this.catalogue.some((a) => a.mbid === album.mbid)) this.catalogue.push(album);
    return h;
  }

  private lookupObject(a: FakeAlbum) {
    const held = this.held.get(a.mbid);
    return {
      id: held?.id ?? 0,
      foreignAlbumId: a.mbid,
      title: a.title,
      albumType: a.type ?? "Album",
      releaseDate: a.year ? `${a.year}-05-01T00:00:00Z` : null,
      secondaryTypes: a.secondaryTypes ?? [],
      // Extra fields Lidarr sends that SoundBucket must tolerate and (in responses) drop.
      overview: "an overview we never forward",
      ratings: { votes: 3, value: 4.5 },
      artist: {
        artistName: a.artist,
        foreignArtistId: a.artistMbid ?? "11111111-1111-4111-8111-111111111111",
        sortName: a.artist,
      },
      images:
        a.cover === null
          ? []
          : [
              {
                coverType: "Cover",
                remoteUrl: a.cover ?? `http://coverartarchive.org/release/${a.mbid}/front.jpg`,
              },
            ],
    };
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server?.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private take(method: string, path: string): Behaviour | undefined {
    for (const key of [`${method} ${path}`, "*"]) {
      const q = this.scripted.get(key);
      if (q?.length) return q.shift();
    }
    return undefined;
  }

  private async handle(req: IncomingMessage, res: import("node:http").ServerResponse) {
    const u = new URL(req.url ?? "/", "http://x");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {
      body = raw;
    }
    const path = u.pathname.replace(/^\/api\/v1/, "") || "/";
    this.calls.push({
      method: req.method ?? "GET",
      path,
      query: Object.fromEntries(u.searchParams),
      headers: req.headers,
      body,
      url: req.url ?? "",
    });
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(typeof payload === "string" ? payload : json(payload));
    };
    if (req.headers["x-api-key"] !== this.apiKey) return send(401, { message: "Unauthorized" });
    const b = this.take(req.method ?? "GET", path);
    if (b?.kind === "slow") await new Promise((r) => setTimeout(r, b.ms));
    if (b?.kind === "status") return send(b.code, { message: "scripted failure: secret detail" });
    if (b?.kind === "malformed") return send(200, "{not json");
    if (b?.kind === "redirect") {
      res.writeHead(302, { location: b.to });
      return res.end();
    }
    if (b?.kind === "oversize") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(`[${"0,".repeat(1_500_000)}0]`);
    }
    const out = this.route(req.method ?? "GET", path, u.searchParams, body);
    if (b?.kind === "drop-after") return req.socket.destroy();
    return send(out.status, out.body);
  }

  private route(
    method: string,
    path: string,
    q: URLSearchParams,
    body: unknown,
  ): { status: number; body: unknown } {
    const ok = (b: unknown) => ({ status: 200, body: b });
    if (method === "GET" && path === "/system/status")
      return ok({ version: this.version, branch: "main" });
    if (method === "GET" && path === "/rootfolder") return ok(this.rootFolders);
    if (method === "GET" && path === "/qualityprofile") return ok(this.qualityProfiles);
    if (method === "GET" && path === "/metadataprofile") return ok(this.metadataProfiles);
    if (method === "GET" && path === "/album/lookup") {
      const term = (q.get("term") ?? "").toLowerCase();
      const hits = term.startsWith("lidarr:")
        ? this.catalogue.filter((a) => a.mbid === term.slice(7))
        : this.catalogue.filter(
            (a) => a.title.toLowerCase().includes(term) || a.artist.toLowerCase().includes(term),
          );
      return ok(hits.map((a) => this.lookupObject(a)));
    }
    if (method === "GET" && path === "/album") {
      const h = this.held.get(q.get("foreignAlbumId") ?? "");
      return ok(
        h
          ? [
              {
                id: h.id,
                monitored: h.monitored,
                title: "ignored",
                statistics: {
                  trackFileCount: h.trackFileCount,
                  totalTrackCount: h.totalTrackCount,
                },
              },
            ]
          : [],
      );
    }
    if (method === "POST" && path === "/album") {
      const b = body as { foreignAlbumId?: string; title?: string };
      const cat = this.catalogue.find((a) => a.mbid === b.foreignAlbumId);
      if (!cat) return { status: 400, body: { message: "unknown album" } };
      const h = this.hold(cat, { monitored: true, trackFileCount: 0 });
      return ok({ id: h.id, foreignAlbumId: cat.mbid, monitored: true });
    }
    if (method === "PUT" && path === "/album/monitor") {
      const b = body as { albumIds?: number[]; monitored?: boolean };
      for (const h of this.held.values()) {
        if (b.albumIds?.includes(h.id)) h.monitored = b.monitored ?? h.monitored;
      }
      return ok([]);
    }
    if (method === "POST" && path === "/command")
      return ok({ id: 1, name: (body as { name?: string })?.name });
    if (method === "GET" && path === "/queue") {
      return ok({ page: 1, pageSize: 200, totalRecords: this.queue.length, records: this.queue });
    }
    if (method === "GET" && path === "/history") {
      const id = Number(q.get("albumId"));
      const records = this.history.get(id) ?? [];
      return ok({ page: 1, pageSize: 20, totalRecords: records.length, records });
    }
    return { status: 404, body: { message: "not found" } };
  }
}
