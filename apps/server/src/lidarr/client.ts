import { z } from "zod";
import type { LidarrMetrics } from "./metrics.js";

/**
 * Lidarr API v1 client (PHASE7-SPEC 7a.2). Every path and payload shape lives in this file so a
 * difference in the admin's Lidarr version is a one-file fix.
 *
 * Safety rules enforced here (PHASE7-SPEC rules 2 to 4):
 * - the origin only ever comes from config; URLs are built from fixed paths, integer ids and
 *   encoded query values; redirects are never followed;
 * - the API key travels in the `X-Api-Key` header only and is never part of an error message;
 * - the only writes are: add album (with its artist, unmonitored), set an album monitored, and the
 *   `AlbumSearch` command. Anything else is refused before a request is made.
 */

export type LidarrErrorCode =
  | "lidarr_unavailable"
  | "lidarr_auth"
  | "lidarr_error"
  | "lidarr_bad_response"
  | "lidarr_misconfigured";

/** A short, sanitised failure: the message is safe to show an admin and never carries Lidarr's body. */
export class LidarrError extends Error {
  constructor(
    readonly code: LidarrErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "LidarrError";
  }
}

export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const PROFILE_TTL_MS = 10 * 60_000;

// --- response shapes: only the fields we use, tolerant of extras and missing optionals ---------

const optStr = z.string().nullish();
const num = z.coerce.number();

const SystemStatus = z.object({ version: z.string().optional() });
const RootFolder = z.object({
  id: num.optional(),
  path: z.string(),
  accessible: z.boolean().optional(),
});
const Profile = z.object({ id: num, name: z.string() });

const LookupArtist = z.looseObject({
  artistName: z.string().default(""),
  foreignArtistId: z.string().default(""),
});
const LookupAlbumRaw = z.looseObject({
  id: num.nullish(),
  foreignAlbumId: z.string(),
  title: z.string().default(""),
  albumType: optStr,
  releaseDate: optStr,
  secondaryTypes: z.array(z.string()).nullish(),
  artist: LookupArtist.nullish(),
  images: z.array(z.object({ coverType: optStr, remoteUrl: optStr, url: optStr })).nullish(),
});

const Statistics = z.object({
  trackFileCount: num.default(0),
  totalTrackCount: num.default(0),
});
const ExistingAlbum = z.object({
  id: num,
  monitored: z.boolean().default(false),
  statistics: Statistics.nullish(),
});

const QueueRecord = z.object({
  albumId: num.nullish(),
  status: optStr,
  trackedDownloadState: optStr,
  size: num.nullish(),
  sizeleft: num.nullish(),
});
const QueuePage = z.union([
  z.object({ records: z.array(QueueRecord) }),
  z.array(QueueRecord).transform((records) => ({ records })),
]);
const HistoryRecord = z.object({
  eventType: z.string().default(""),
  albumId: num.nullish(),
  date: optStr,
});
const HistoryPage = z.union([
  z.object({ records: z.array(HistoryRecord) }),
  z.array(HistoryRecord).transform((records) => ({ records })),
]);

// --- what callers get ----------------------------------------------------------------------

export interface LidarrAlbum {
  mbid: string;
  title: string;
  albumType: string | null;
  year: number | null;
  secondaryTypes: string[];
  artistName: string;
  artistMbid: string;
  /** Lidarr's cover URL (`remoteUrl`), unfiltered: callers allow-list before use. */
  coverUrl: string | null;
  /** Lidarr's own album id; present when the album is already in Lidarr. */
  lidarrId: number | null;
  /** The lookup object as Lidarr returned it: the add call posts it back (never sent to clients). */
  raw: Record<string, unknown>;
}

export interface LidarrExistingAlbum {
  id: number;
  monitored: boolean;
  trackFileCount: number;
  totalTrackCount: number;
}

export interface LidarrQueueEntry {
  albumId: number;
  status: string | null;
  state: string | null;
  size: number;
  sizeLeft: number;
}

export interface LidarrHistoryEntry {
  eventType: string;
  albumId: number | null;
  date: string | null;
}

export interface LidarrRootFolder {
  path: string;
  accessible: boolean;
}

export interface LidarrClientOptions {
  /** Origin plus optional URL base from `SB_LIDARR_URL`; no trailing slash. */
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  qualityProfile?: string;
  metadataProfile?: string;
  rootFolderPath: string;
  metrics?: Pick<LidarrMetrics, "requests" | "latency">;
  /** Test hook. */
  fetch?: typeof fetch;
  now?: () => number;
}

export interface LidarrClient {
  status(): Promise<{ version: string | null }>;
  rootFolders(): Promise<LidarrRootFolder[]>;
  qualityProfiles(): Promise<{ id: number; name: string }[]>;
  metadataProfiles(): Promise<{ id: number; name: string }[]>;
  /** Free-text album search against Lidarr's metadata server. */
  lookupAlbums(term: string): Promise<LidarrAlbum[]>;
  /** One album by release-group MBID (`null` when Lidarr's lookup does not know it). */
  lookupAlbum(mbid: string): Promise<LidarrAlbum | null>;
  /** The album as Lidarr holds it, when it does. */
  findAlbum(mbid: string): Promise<LidarrExistingAlbum | null>;
  /** Add the album and its artist (artist unmonitored, only this album monitored). Returns the id. */
  addAlbum(album: LidarrAlbum): Promise<number | null>;
  monitorAlbum(id: number): Promise<void>;
  searchAlbum(id: number): Promise<void>;
  queue(): Promise<LidarrQueueEntry[]>;
  history(albumId: number): Promise<LidarrHistoryEntry[]>;
  /** Resolves the configured profile names to ids (cached 10 minutes). */
  resolveProfiles(): Promise<{ qualityProfileId: number; metadataProfileId: number }>;
}

const yearOf = (d: string | null | undefined): number | null => {
  const y = d ? Number(d.slice(0, 4)) : Number.NaN;
  return Number.isInteger(y) && y > 0 ? y : null;
};

function toAlbum(raw: z.infer<typeof LookupAlbumRaw>): LidarrAlbum {
  const images = raw.images ?? [];
  const cover = images.find((i) => (i.coverType ?? "").toLowerCase() === "cover") ?? images[0];
  return {
    mbid: raw.foreignAlbumId,
    title: raw.title,
    albumType: raw.albumType ?? null,
    year: yearOf(raw.releaseDate),
    secondaryTypes: raw.secondaryTypes ?? [],
    artistName: raw.artist?.artistName ?? "",
    artistMbid: raw.artist?.foreignArtistId ?? "",
    coverUrl: cover?.remoteUrl ?? null,
    lidarrId: raw.id && raw.id > 0 ? raw.id : null,
    raw: raw as Record<string, unknown>,
  };
}

type Method = "GET" | "POST" | "PUT";

/**
 * The write allow-list (PHASE7-SPEC rule 4). `isWriteAllowed` is exported so a test can assert the
 * rule without a network.
 */
export function isWriteAllowed(method: string, path: string, body: unknown): boolean {
  if (method === "GET") return true;
  if (method === "POST" && path === "/album") return true;
  if (method === "PUT" && path === "/album/monitor") return true;
  if (method === "POST" && path === "/command") {
    return (body as { name?: unknown } | null)?.name === "AlbumSearch";
  }
  return false;
}

const intId = (n: number): string => {
  if (!Number.isSafeInteger(n) || n < 0) throw new LidarrError("lidarr_error", "invalid id");
  return String(n);
};

export function createLidarrClient(o: LidarrClientOptions): LidarrClient {
  const doFetch = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  let profiles: {
    at: number;
    ids: { qualityProfileId: number; metadataProfileId: number };
  } | null = null;

  async function readBody(res: Response): Promise<string> {
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      void res.body?.cancel().catch(() => {});
      throw new LidarrError("lidarr_bad_response", "Lidarr's response was too large");
    }
    if (!res.body) return "";
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => {});
        throw new LidarrError("lidarr_bad_response", "Lidarr's response was too large");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async function call<T>(
    label: string,
    method: Method,
    path: string,
    schema: z.ZodType<T>,
    opts: { query?: Record<string, string>; body?: unknown } = {},
  ): Promise<T> {
    if (!isWriteAllowed(method, path, opts.body)) {
      throw new LidarrError("lidarr_error", "refused: SoundBucket does not make this call");
    }
    const query = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : "";
    const url = `${o.baseUrl}/api/v1${path}${query}`;
    const started = now();
    let outcome = "ok";
    try {
      let res: Response;
      try {
        res = await doFetch(url, {
          method,
          redirect: "manual",
          signal: AbortSignal.timeout(o.timeoutMs),
          headers: {
            "x-api-key": o.apiKey,
            accept: "application/json",
            ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
      } catch {
        // Network error, DNS, refused connection, timeout: never include the cause (it can echo the URL).
        outcome = "unavailable";
        throw new LidarrError("lidarr_unavailable", "Lidarr could not be reached");
      }
      if (res.status === 401 || res.status === 403) {
        void res.body?.cancel().catch(() => {});
        outcome = "auth";
        throw new LidarrError(
          "lidarr_auth",
          "Lidarr refused the API key: check SB_LIDARR_API_KEY",
          res.status,
        );
      }
      if (res.status >= 300) {
        void res.body?.cancel().catch(() => {});
        outcome = res.status < 400 ? "redirect" : "error";
        throw new LidarrError("lidarr_error", `Lidarr answered HTTP ${res.status}`, res.status);
      }
      let text: string;
      try {
        text = await readBody(res);
      } catch (err) {
        if (err instanceof LidarrError) {
          outcome = "bad_response";
          throw err;
        }
        outcome = "unavailable";
        throw new LidarrError("lidarr_unavailable", "Lidarr could not be reached");
      }
      let json: unknown;
      try {
        json = text.trim() === "" ? {} : JSON.parse(text);
      } catch {
        outcome = "bad_response";
        throw new LidarrError("lidarr_bad_response", "Lidarr sent a response that is not JSON");
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        outcome = "bad_response";
        throw new LidarrError(
          "lidarr_bad_response",
          "Lidarr's response was not in the expected shape (is this Lidarr v2?)",
        );
      }
      return parsed.data;
    } finally {
      o.metrics?.requests.inc({ call: label, outcome });
      o.metrics?.latency.observe({ call: label }, (now() - started) / 1000);
    }
  }

  const anything = z.unknown();

  const self: LidarrClient = {
    async status() {
      const s = await call("status", "GET", "/system/status", SystemStatus);
      return { version: s.version ?? null };
    },
    async rootFolders() {
      const r = await call("rootfolder", "GET", "/rootfolder", z.array(RootFolder));
      return r.map((f) => ({ path: f.path, accessible: f.accessible ?? true }));
    },
    qualityProfiles: () => call("qualityprofile", "GET", "/qualityprofile", z.array(Profile)),
    metadataProfiles: () => call("metadataprofile", "GET", "/metadataprofile", z.array(Profile)),

    async lookupAlbums(term) {
      const r = await call("album_lookup", "GET", "/album/lookup", z.array(LookupAlbumRaw), {
        query: { term },
      });
      return r.filter((a) => a.foreignAlbumId).map(toAlbum);
    },
    // (verify) `term=lidarr:<release-group MBID>` is Lidarr's lookup-by-id form; check it on your version.
    async lookupAlbum(mbid) {
      const r = await self.lookupAlbums(`lidarr:${mbid}`);
      return r.find((a) => a.mbid === mbid) ?? null;
    },
    async findAlbum(mbid) {
      const r = await call("album_get", "GET", "/album", z.array(ExistingAlbum), {
        query: { foreignAlbumId: mbid },
      });
      const a = r[0];
      if (!a) return null;
      return {
        id: a.id,
        monitored: a.monitored,
        trackFileCount: a.statistics?.trackFileCount ?? 0,
        totalTrackCount: a.statistics?.totalTrackCount ?? 0,
      };
    },
    async addAlbum(album) {
      const ids = await self.resolveProfiles();
      const lookupArtist = (album.raw.artist ?? {}) as Record<string, unknown>;
      const body = {
        ...album.raw,
        monitored: true,
        addOptions: { searchForNewAlbum: true },
        artist: {
          ...lookupArtist,
          qualityProfileId: ids.qualityProfileId,
          metadataProfileId: ids.metadataProfileId,
          rootFolderPath: o.rootFolderPath,
          monitored: false,
          monitorNewItems: "none",
          // Lidarr 3.x applies these after its first refresh of a new artist: "none" alone would
          // unmonitor our album too, so name it. The search is started explicitly by the caller.
          addOptions: {
            monitor: "none",
            albumsToMonitor: [album.mbid],
            searchForMissingAlbums: false,
          },
        },
      };
      const r = await call("album_add", "POST", "/album", z.looseObject({ id: num.nullish() }), {
        body,
      });
      return r.id && r.id > 0 ? r.id : null;
    },
    async monitorAlbum(id) {
      await call("album_monitor", "PUT", "/album/monitor", anything, {
        body: { albumIds: [Number(intId(id))], monitored: true },
      });
    },
    async searchAlbum(id) {
      await call("command", "POST", "/command", anything, {
        body: { name: "AlbumSearch", albumIds: [Number(intId(id))] },
      });
    },
    async queue() {
      const r = await call("queue", "GET", "/queue", QueuePage, {
        query: { page: "1", pageSize: "200", includeAlbum: "false" },
      });
      const out: LidarrQueueEntry[] = [];
      for (const q of r.records) {
        if (!q.albumId) continue;
        out.push({
          albumId: q.albumId,
          status: q.status ?? null,
          state: q.trackedDownloadState ?? null,
          size: q.size ?? 0,
          sizeLeft: q.sizeleft ?? 0,
        });
      }
      return out;
    },
    async history(albumId) {
      const r = await call("history", "GET", "/history", HistoryPage, {
        query: { albumId: intId(albumId), pageSize: "20" },
      });
      return r.records.map((h) => ({
        eventType: h.eventType,
        albumId: h.albumId ?? null,
        date: h.date ?? null,
      }));
    },
    async resolveProfiles() {
      if (profiles && now() - profiles.at < PROFILE_TTL_MS) return profiles.ids;
      const [q, m] = await Promise.all([self.qualityProfiles(), self.metadataProfiles()]);
      const pick = (
        list: { id: number; name: string }[],
        name: string | undefined,
        what: string,
      ) => {
        const hit = name ? list.find((p) => p.name === name) : list[0];
        if (!hit) {
          throw new LidarrError(
            "lidarr_misconfigured",
            name
              ? `Lidarr has no ${what} profile named "${name}"`
              : `Lidarr has no ${what} profiles`,
          );
        }
        return hit.id;
      };
      const ids = {
        qualityProfileId: pick(q, o.qualityProfile, "quality"),
        metadataProfileId: pick(m, o.metadataProfile, "metadata"),
      };
      profiles = { at: now(), ids };
      return ids;
    },
  };
  return self;
}
