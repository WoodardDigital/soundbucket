import type { Album, Catalog } from "./catalog.ts";
import { albumFolder, artistOf, safeSegment, trackFileName } from "./catalog.ts";
import type { Config } from "./config.ts";
import { makeMp3 } from "./media.ts";
import type { Store } from "./s3.ts";
import { postWebhook, type WebhookResult } from "./webhook.ts";

interface Held {
  id: number;
  mbid: string;
  monitored: boolean;
  trackFileCount: number;
  totalTrackCount: number;
}
interface QueueRecord {
  id: number;
  albumId: number;
  title: string;
  status: string;
  trackedDownloadState: string;
  size: number;
  sizeleft: number;
  downloadId: string;
}
interface HistoryRecord {
  id: number;
  eventType: string;
  albumId: number;
  date: string;
  sourceTitle: string;
}

export interface LidarrDeps {
  config: Config;
  catalog: Catalog;
  store: Store | null;
  cover: (album: Album) => Promise<Buffer>;
  log: (level: "info" | "debug" | "error", msg: string) => void;
}

export class ControlError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const releaseDate = (a: Album) => `${a.year}-05-01T00:00:00Z`;

/** Fake Lidarr v1: the endpoints `src/lidarr/client.ts` calls, plus grab/complete drivers. */
export class LidarrFake {
  held = new Map<string, Held>();
  queue: QueueRecord[] = [];
  history = new Map<number, HistoryRecord[]>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private auto = new Set<string>();
  private nextRecord = 1;
  private readonly d: LidarrDeps;

  constructor(d: LidarrDeps) {
    this.d = d;
    this.reset();
  }

  private albumId = (a: Album): number => 100 + this.d.catalog.albums.indexOf(a);
  private artistId = (a: Album): number =>
    10 + this.d.catalog.artists.findIndex((x) => x.mbid === a.artistMbid);

  reset(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.auto.clear();
    this.held.clear();
    this.queue = [];
    this.history.clear();
    this.nextRecord = 1;
    for (const a of this.d.catalog.albums) {
      if (a.state === "seeded") {
        this.held.set(a.mbid, {
          id: this.albumId(a),
          mbid: a.mbid,
          monitored: true,
          trackFileCount: a.tracks.length,
          totalTrackCount: a.tracks.length,
        });
      }
    }
  }

  close(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private lookupObject(a: Album) {
    const artist = artistOf(this.d.catalog, a);
    return {
      id: this.held.get(a.mbid)?.id ?? 0,
      foreignAlbumId: a.mbid,
      title: a.title,
      albumType: a.type,
      releaseDate: releaseDate(a),
      secondaryTypes: [],
      genres: a.genres,
      overview: "an overview we never forward",
      ratings: { votes: 3, value: 4.5 },
      monitored: false,
      artist: {
        artistName: artist.name,
        foreignArtistId: artist.mbid,
        sortName: artist.sortName,
        id: 0,
      },
      images: [],
    };
  }

  /** Route one authenticated `/api/v1` call. */
  async route(
    method: string,
    path: string,
    q: URLSearchParams,
    body: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const ok = (b: unknown) => ({ status: 200, body: b });
    const cat = this.d.catalog;
    if (method === "GET" && path === "/system/status")
      return ok({
        version: "2.9.6.4552",
        branch: "main",
        appName: "Lidarr",
        instanceName: "Lidarr",
      });
    if (method === "GET" && path === "/rootfolder")
      return ok([{ id: 1, path: "/music", accessible: true }]);
    if (method === "GET" && path === "/qualityprofile") return ok([{ id: 1, name: "Any" }]);
    if (method === "GET" && path === "/metadataprofile") return ok([{ id: 1, name: "Standard" }]);
    if (method === "GET" && path === "/album/lookup") {
      const term = (q.get("term") ?? "").trim().toLowerCase();
      const hits = term.startsWith("lidarr:")
        ? cat.albums.filter((a) => a.mbid === term.slice(7))
        : cat.albums.filter(
            (a) =>
              a.title.toLowerCase().includes(term) ||
              artistOf(cat, a).name.toLowerCase().includes(term),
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
                foreignAlbumId: h.mbid,
                monitored: h.monitored,
                title: cat.albums.find((a) => a.mbid === h.mbid)?.title ?? "",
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
      const b = (body ?? {}) as {
        foreignAlbumId?: string;
        addOptions?: { searchForNewAlbum?: boolean };
      };
      const album = cat.albums.find((a) => a.mbid === b.foreignAlbumId);
      if (!album) return { status: 400, body: { message: "unknown album" } };
      let h = this.held.get(album.mbid);
      if (!h) {
        h = {
          id: this.albumId(album),
          mbid: album.mbid,
          monitored: true,
          trackFileCount: 0,
          totalTrackCount: album.tracks.length,
        };
        this.held.set(album.mbid, h);
      }
      if (b.addOptions?.searchForNewAlbum) this.maybeAuto(album.mbid);
      return ok({ id: h.id, foreignAlbumId: album.mbid, monitored: h.monitored });
    }
    if (method === "PUT" && path === "/album/monitor") {
      const b = (body ?? {}) as { albumIds?: number[]; monitored?: boolean };
      for (const h of this.held.values()) {
        if (b.albumIds?.includes(h.id)) h.monitored = b.monitored ?? h.monitored;
      }
      return ok([]);
    }
    if (method === "POST" && path === "/command") {
      const b = (body ?? {}) as { name?: string; albumIds?: number[] };
      if (b.name === "AlbumSearch") {
        for (const id of b.albumIds ?? []) {
          const h = [...this.held.values()].find((x) => x.id === id);
          if (h) this.maybeAuto(h.mbid);
        }
      }
      return ok({
        id: this.nextRecord++,
        name: b.name,
        status: "queued",
        queued: new Date().toISOString(),
      });
    }
    if (method === "GET" && path === "/queue") {
      return ok({ page: 1, pageSize: 200, totalRecords: this.queue.length, records: this.queue });
    }
    if (method === "GET" && path === "/history") {
      const records = this.history.get(Number(q.get("albumId"))) ?? [];
      return ok({ page: 1, pageSize: 20, totalRecords: records.length, records });
    }
    return { status: 404, body: { message: "not found" } };
  }

  // --- auto mode ---------------------------------------------------------------------------------

  private maybeAuto(mbid: string): void {
    const secs = this.d.config.autoCompleteSeconds;
    if (secs <= 0 || this.auto.has(mbid)) return;
    const h = this.held.get(mbid);
    if (!h || h.trackFileCount >= h.totalTrackCount) return;
    this.auto.add(mbid);
    const later = (ms: number, fn: () => Promise<unknown>) => {
      const t = setTimeout(() => {
        this.timers.delete(t);
        fn().catch((err) => this.d.log("error", `auto lifecycle failed: ${String(err)}`));
      }, ms);
      this.timers.add(t);
    };
    later(1000, () => this.grab(mbid));
    later(Math.max(secs * 1000, 1100), async () => {
      try {
        await this.complete(mbid);
      } finally {
        this.auto.delete(mbid);
      }
    });
  }

  // --- control: grab and complete ---------------------------------------------------------------

  private requireHeld(mbid: string): { album: Album; held: Held } {
    const album = this.d.catalog.albums.find((a) => a.mbid === mbid);
    if (!album) throw new ControlError(404, "unknown album");
    const held = this.held.get(mbid);
    if (!held) throw new ControlError(409, "album has not been requested (not held by Lidarr)");
    return { album, held };
  }

  private addHistory(albumId: number, eventType: string, title: string): void {
    const list = this.history.get(albumId) ?? [];
    list.unshift({
      id: this.nextRecord++,
      eventType,
      albumId,
      date: new Date().toISOString(),
      sourceTitle: title,
    });
    this.history.set(albumId, list);
  }

  private webhookBase(album: Album, held: Held, eventType: string) {
    const artist = artistOf(this.d.catalog, album);
    const a = {
      id: held.id,
      mbId: album.mbid,
      title: album.title,
      releaseDate: releaseDate(album),
    };
    return {
      eventType,
      instanceName: "Lidarr",
      applicationUrl: "",
      artist: {
        id: this.artistId(album),
        name: artist.name,
        path: `/music/${safeSegment(artist.name)}`,
        mbId: artist.mbid,
      },
      albums: [a],
      downloadClient: "SABnzbd",
      downloadClientType: "Sabnzbd",
      downloadId: `SABnzbd_nzo_${album.mbid.slice(0, 8)}`,
    };
  }

  async grab(mbid: string): Promise<{ queue: QueueRecord; webhook: WebhookResult }> {
    const { album, held } = this.requireHeld(mbid);
    this.queue = this.queue.filter((r) => r.albumId !== held.id);
    const size = album.tracks.length * 5_000_000;
    const rec: QueueRecord = {
      id: this.nextRecord++,
      albumId: held.id,
      title: `${artistOf(this.d.catalog, album).name} - ${album.title}`,
      status: "downloading",
      trackedDownloadState: "downloading",
      size,
      sizeleft: Math.round(size / 2),
      downloadId: `SABnzbd_nzo_${album.mbid.slice(0, 8)}`,
    };
    this.queue.push(rec);
    this.addHistory(held.id, "grabbed", rec.title);
    const webhook = await postWebhook(this.d.config, {
      ...this.webhookBase(album, held, "Grab"),
      release: { quality: "MP3-320", qualityVersion: 1, releaseTitle: rec.title, size },
    });
    return { queue: rec, webhook };
  }

  async complete(mbid: string): Promise<{ uploaded: string[]; webhook: WebhookResult }> {
    const { album, held } = this.requireHeld(mbid);
    const { store, config, catalog } = this.d;
    if (!store) throw new ControlError(503, "no S3 endpoint configured (FAKES_S3_ENDPOINT)");
    const artist = artistOf(catalog, album);
    const folder = albumFolder(catalog, album);
    const cover = await this.d.cover(album);
    const uploaded: string[] = [];
    const trackFiles: { id: number; path: string; quality: unknown; size: number }[] = [];
    for (let i = 0; i < album.tracks.length; i++) {
      const t = album.tracks[i] as Album["tracks"][number];
      const name = trackFileName(album, i);
      const bytes = await makeMp3({
        seconds: t.seconds,
        frequency: 220 + 55 * i,
        cover,
        tags: {
          title: t.title,
          artist: artist.name,
          album_artist: artist.name,
          album: album.title,
          track: `${i + 1}/${album.tracks.length}`,
          disc: "1/1",
          date: String(album.year),
          "MusicBrainz Release Group Id": album.mbid,
          "MusicBrainz Album Id": album.releaseMbid,
          "MusicBrainz Artist Id": artist.mbid,
          "MusicBrainz Album Artist Id": artist.mbid,
        },
      });
      const key = `${config.libraryPrefix}${folder}${name}`;
      await store.put(key, bytes, "audio/mpeg");
      uploaded.push(key);
      trackFiles.push({
        id: held.id * 100 + i + 1,
        path: `/music/${folder}${name}`,
        quality: {
          quality: { id: 2, name: "MP3-320" },
          revision: { version: 1, real: 0, isRepack: false },
        },
        size: bytes.length,
      });
    }
    held.trackFileCount = held.totalTrackCount;
    this.queue = this.queue.filter((r) => r.albumId !== held.id);
    this.addHistory(held.id, "trackFileImported", `${artist.name} - ${album.title}`);
    const base = this.webhookBase(album, held, "Download");
    const webhook = await postWebhook(config, {
      ...base,
      album: base.albums[0],
      trackFiles,
      isUpgrade: false,
    });
    return { uploaded, webhook };
  }
}
