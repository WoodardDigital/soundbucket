import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { handleAudnexus } from "./audnexus.ts";
import { type Catalog, loadCatalog } from "./catalog.ts";
import type { Config } from "./config.ts";
import { GoogleFake } from "./google.ts";
import { notFound, readJson, sendJson } from "./http.ts";
import { ControlError, LidarrFake } from "./lidarr.ts";
import { makeJpeg } from "./media.ts";
import { MusicBrainzFake } from "./musicbrainz.ts";
import { PodcastFake } from "./podcasts.ts";
import { createStore, type Store } from "./s3.ts";

const LEVELS = { silent: 0, error: 1, info: 2, debug: 3 } as const;

export interface CallLogEntry {
  at: string;
  method: string;
  path: string;
  status: number;
}

export interface Fakes {
  config: Config;
  catalog: Catalog;
  server: Server;
  lidarr: LidarrFake;
  podcasts: PodcastFake;
  google: GoogleFake;
  calls: CallLogEntry[];
  /** Listen on `port` (default config.port); with port 0 the real port is returned. */
  listen(port?: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

export async function createFakes(
  config: Config,
  catalog: Catalog = loadCatalog(config.catalogPath),
): Promise<Fakes> {
  const log = (level: "info" | "debug" | "error", msg: string) => {
    if (LEVELS[config.logLevel] >= LEVELS[level]) console.log(`[fakes] ${msg}`);
  };
  const store: Store | null = config.s3 ? createStore(config.s3) : null;

  // Covers are generated once, up front.
  const albumCovers = new Map<string, Buffer>();
  const podcastCovers = new Map<string, Buffer>();
  await Promise.all([
    ...catalog.albums.map(async (a) => albumCovers.set(a.mbid, await makeJpeg(a.mbid))),
    ...catalog.podcasts.map(async (p) => podcastCovers.set(p.id, await makeJpeg(p.id))),
  ]);

  const lidarr = new LidarrFake({
    config,
    catalog,
    store,
    cover: async (a) => albumCovers.get(a.mbid) as Buffer,
    log,
  });
  const podcasts = new PodcastFake(catalog, () => config.publicBase, podcastCovers);
  const mb = new MusicBrainzFake(catalog, albumCovers);
  const google = new GoogleFake(config, catalog);
  await google.init();
  const calls: CallLogEntry[] = [];

  const record = (req: IncomingMessage, path: string, status: number) => {
    if (path.startsWith("/__")) return;
    calls.push({ at: new Date().toISOString(), method: req.method ?? "GET", path, status });
    if (calls.length > 200) calls.splice(0, calls.length - 200);
  };

  const state = () => ({
    lidarr: {
      held: [...lidarr.held.values()].map((h) => ({
        ...h,
        title: catalog.albums.find((a) => a.mbid === h.mbid)?.title,
      })),
      queue: lidarr.queue,
    },
    google: google.state(),
    calls,
    podcasts: [...podcasts.state.values()].map((s) => ({
      id: s.podcast.id,
      title: s.podcast.title,
      episodes: s.episodes.length,
      newest: s.episodes[0]?.guid ?? null,
      lastModified: new Date(s.modified).toUTCString(),
    })),
    catalog: {
      albums: catalog.albums.map((a) => ({ mbid: a.mbid, title: a.title, state: a.state })),
      audiobooks: catalog.audiobooks.map((b) => b.asin),
    },
    config: {
      port: config.port,
      publicBase: config.publicBase,
      s3: config.s3
        ? { endpoint: config.s3.endpoint, bucket: config.s3.bucket, region: config.s3.region }
        : null,
      libraryPrefix: config.libraryPrefix,
      sbUrl: config.sbUrl,
      webhookConfigured: config.webhookPassword !== "",
      autoCompleteSeconds: config.autoCompleteSeconds,
    },
  });

  async function control(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    q: URLSearchParams,
  ): Promise<void> {
    const method = req.method ?? "GET";
    if (method === "GET" && path === "/__control/google/service-account.json") {
      try {
        const text = google.serviceAccountJson();
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(text),
        });
        return void res.end(text);
      } catch (err) {
        if (err instanceof ControlError) return sendJson(res, err.status, { error: err.message });
        throw err;
      }
    }
    if (method === "GET" && path === "/__control/state") return sendJson(res, 200, state());
    if (method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
    if (path === "/__control/reset") {
      lidarr.reset();
      podcasts.reset();
      google.reset();
      calls.length = 0;
      let purged: string[] | null = null;
      if (q.get("purge") === "1") {
        if (!store) return sendJson(res, 503, { error: "no S3 endpoint configured" });
        purged = await store.purge(config.libraryPrefix);
      }
      return sendJson(res, 200, {
        ok: true,
        reset: [
          "lidarr held set",
          "lidarr queue",
          "lidarr history",
          "call log",
          "podcast episodes",
          ...(google.enabled ? ["google drive files, tokens, codes, upload sessions, faults"] : []),
        ],
        minioObjects:
          purged === null
            ? "not deleted: objects uploaded by complete() remain in the bucket (use ?purge=1)"
            : `purged ${purged.length} object(s) created by the fakes`,
        purged: purged ?? undefined,
      });
    }
    let m = /^\/__control\/podcast\/([^/]+)\/new-episode$/.exec(path);
    if (m) {
      const body = (await readJson(req)) as { title?: string; seconds?: number } | undefined;
      const ep = podcasts.newEpisode(
        decodeURIComponent(m[1] as string),
        typeof body === "object" && body ? body : {},
      );
      return ep ? sendJson(res, 200, ep) : notFound(res, "unknown podcast");
    }
    m = /^\/__control\/google\/([a-z-]+)$/.exec(path);
    if (m) {
      try {
        const body = (await readJson(req)) as Record<string, unknown> | undefined;
        return sendJson(
          res,
          200,
          await google.control(m[1] as string, typeof body === "object" && body ? body : {}),
        );
      } catch (err) {
        if (err instanceof ControlError) return sendJson(res, err.status, { error: err.message });
        throw err;
      }
    }
    m = /^\/__control\/lidarr\/(grab|complete)\/([^/]+)$/.exec(path);
    if (m) {
      try {
        const mbid = decodeURIComponent(m[2] as string);
        return sendJson(
          res,
          200,
          m[1] === "grab" ? await lidarr.grab(mbid) : await lidarr.complete(mbid),
        );
      } catch (err) {
        if (err instanceof ControlError) return sendJson(res, err.status, { error: err.message });
        throw err;
      }
    }
    return notFound(res);
  }

  async function dispatch(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    q: URLSearchParams,
  ): Promise<void> {
    if (path === "/__health") return sendJson(res, 200, { ok: true });
    if (path.startsWith("/__control/")) return control(req, res, path, q);

    if (path.startsWith("/lidarr/api/v1/") || path === "/lidarr/api/v1") {
      if (req.headers["x-api-key"] !== config.lidarrApiKey)
        return sendJson(res, 401, { message: "Unauthorized" });
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readJson(req);
      const out = await lidarr.route(
        req.method ?? "GET",
        path.slice("/lidarr/api/v1".length) || "/",
        q,
        body,
      );
      return sendJson(res, out.status, out.body);
    }
    if (path === "/google" || path.startsWith("/google/")) {
      if (await google.handle(req, res, path, q)) return;
      return notFound(res);
    }
    if (mb.handle(req, res, path, q)) return;
    if (handleAudnexus(req, res, path, q, catalog)) return;
    if (await podcasts.handle(req, res, path, q)) return;
    return notFound(res);
  }

  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    res.on("finish", () => {
      record(req, u.pathname, res.statusCode);
      log("info", `${req.method} ${u.pathname} ${res.statusCode}`);
    });
    dispatch(req, res, u.pathname, u.searchParams).catch((err) => {
      log(
        "error",
        `${req.method} ${u.pathname} failed: ${err instanceof Error ? err.stack : String(err)}`,
      );
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
      else res.destroy();
    });
  });

  void podcasts.warm();

  return {
    config,
    catalog,
    server,
    lidarr,
    podcasts,
    google,
    calls,
    async listen(port = config.port, host = "0.0.0.0") {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      return (server.address() as AddressInfo).port;
    },
    async close() {
      lidarr.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      store?.destroy();
    },
  };
}
