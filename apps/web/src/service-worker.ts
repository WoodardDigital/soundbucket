/// <reference types="@sveltejs/kit" />
/// <reference no-default-lib="true" />
/// <reference lib="esnext" />
/// <reference lib="webworker" />

import onlineOnlyFiles from "virtual:sb-precache-skip";
import type { EpisodeDetail, EpisodeSummary, PodcastDetail } from "@soundbucket/api";
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from "workbox-precaching";
import { NavigationRoute, registerRoute } from "workbox-routing";
import { CacheFirst, NetworkOnly } from "workbox-strategies";
import { version } from "$app/env";
import { assets, immutable } from "$app/manifest";
import { PERIODIC_TAG, runAutoDownload } from "./lib/offline/auto-download";
import {
  type BgEventLike,
  batchFiles,
  bgId,
  handleBgAbort,
  handleBgClick,
  handleBgFail,
  handleBgSuccess,
  parseBgId,
} from "./lib/offline/bgfetch-sw";
import {
  COVER_CACHE,
  musicCoverTargets,
  PINNED_COVER_CACHE,
  prefetchCoverList,
  prefetchCovers,
} from "./lib/offline/covers";
import { DevMode } from "./lib/offline/dev-mode";
import {
  handleEpisodeBgAbort,
  handleEpisodeBgFail,
  handleEpisodeBgSuccess,
  isEpisodeReg,
} from "./lib/offline/episode-bgfetch-sw";
import { bgIdEpisode, episodeFetchPath } from "./lib/offline/episode-downloads";
import { networkGate } from "./lib/offline/foreground";
import {
  type EpisodeDownloadRecord,
  getEpisodeDownload,
  getMeta,
  type MusicDownloadRecord,
  putEpisodeDownload,
  updateDownload,
  updateMusicDownload,
} from "./lib/offline/idb";
import {
  bgIdMusic,
  handleMusicBgAbort,
  handleMusicBgFail,
  handleMusicBgSuccess,
  parseBgIdMusic,
  trackDownloadPath,
} from "./lib/offline/music-bgfetch-sw";
import { shouldPrecache } from "./lib/offline/precache-plan";

const COVER_MAX_ENTRIES = 600;
/** Trim once every this many new browse covers (and on the first one after the worker starts). */
const COVER_TRIM_EVERY = 25;
let coversSinceTrim = COVER_TRIM_EVERY;

/** Keep the browse cover cache at most COVER_MAX_ENTRIES entries (oldest inserted go first). */
async function trimCovers(): Promise<void> {
  coversSinceTrim = 0;
  const cache = await caches.open(COVER_CACHE);
  const keys = await cache.keys();
  for (const k of keys.slice(0, Math.max(0, keys.length - COVER_MAX_ENTRIES)))
    await cache.delete(k);
}

const sw = self as unknown as ServiceWorkerGlobalScope;

// ---- Dev "zero cache" mode (server SB_DEV_NO_CACHE) -------------------------------------------
// The server says via GET /api/web-config. Unknown counts as off: a page load never waits for the
// answer (see lib/offline/dev-mode.ts). Only the app shell is affected: media, cover and download
// caches are never touched here.
const devMode = new DevMode({
  async fetchFlag() {
    const res = await fetch("/api/web-config", {
      cache: "no-store",
      credentials: "same-origin",
      signal: AbortSignal.timeout(4000),
    });
    const body = res.ok ? ((await res.json()) as { devNoCache?: unknown }) : null;
    return body?.devNoCache === true;
  },
  onEnabled: () => dropPrecache(),
});

/** Delete only Workbox's precache of the app shell (`workbox-precache-v2-…`). */
async function dropPrecache(): Promise<void> {
  for (const name of await caches.keys()) {
    if (name.startsWith("workbox-precache")) await caches.delete(name);
  }
}

/**
 * Paths the server answers itself; the worker never serves the app shell for them. `/s/` is a shared
 * clip's public page (snippet sharing): the server renders it, and the link is opened by people who
 * may never have used the app.
 */
const SERVER_PATHS = /^\/(?:api\/|healthz|readyz|metrics|oauth\/|mcp(?:\/|$)|\.well-known\/|s\/)/;

const isShellRequest = (url: URL, request: Request): boolean =>
  request.method === "GET" &&
  (request.mode === "navigate" || url.pathname.startsWith("/_app/")) &&
  url.origin === sw.location?.origin;

sw.addEventListener("install", (event) => {
  event.waitUntil(
    devMode.refresh().then((dev) => {
      if (dev) return sw.skipWaiting();
    }),
  );
});

// Registered before the precache routes, so it wins while dev mode is on: the network first and a
// cached copy only when the network fails. While the flag is unknown or off the precache answers.
registerRoute(
  ({ url, request }) =>
    isShellRequest(url, request) && !SERVER_PATHS.test(url.pathname) && devMode.networkFirst(),
  async ({ request }) => {
    try {
      return await fetch(request);
    } catch (err) {
      const hit = await caches.match(request.mode === "navigate" ? "/index.html" : request);
      if (hit) return hit;
      throw err;
    }
  },
);

// A newer build is installed and waiting (it takes over only when the user taps "Refresh"):
// page loads come from the network so they get the new shell, the cached one only offline.
// Without this, a route the cached build does not know (a new page, e.g. /connect/authorize)
// loops forever: SvelteKit sees the newer version.json, asks for a worker update and reloads,
// and this worker serves the same old shell again.
registerRoute(
  ({ url, request }) =>
    request.mode === "navigate" &&
    isShellRequest(url, request) &&
    !SERVER_PATHS.test(url.pathname) &&
    !!sw.registration.waiting,
  async ({ request }) => {
    try {
      return await fetch(request);
    } catch (err) {
      const hit = await caches.match("/index.html");
      if (hit) return hit;
      throw err;
    }
  },
);

// Precache the app shell: SvelteKit's build output and static files, plus the SPA fallback page.
// Online-only pages (admin, upload, Drive, setup) and rare font subsets are left out: they load from
// the network when opened (lib/offline/precache-plan.ts).
const onlineOnly = new Set(onlineOnlyFiles);
const manifest = [
  ...immutable
    .filter((e) => shouldPrecache(e.path, onlineOnly))
    .map((e) => ({ url: `/${e.path.replace(/^\//, "")}`, revision: null })),
  ...assets.map((e) => ({ url: `/${String(e.path).replace(/^\//, "")}`, revision: version })),
  { url: "/index.html", revision: version },
];
precacheAndRoute(manifest);
cleanupOutdatedCaches();

// Offline SPA navigation: serve the precached index.html for every navigation except /api/*.
registerRoute(
  new NavigationRoute(createHandlerBoundToURL("/index.html"), {
    // /oauth/authorize is a server redirect (phase 9a), not an app route; /mcp and /.well-known
    // belong to the server too.
    denylist: [
      /^\/api\//,
      /^\/healthz/,
      /^\/readyz/,
      /^\/metrics/,
      /^\/oauth\//,
      /^\/mcp(?:\/|$)/,
      /^\/\.well-known\//,
      /^\/s\//,
    ],
  }),
);

// Covers: cache first (the URLs carry ?v=<hash>), only 200s. Covers of downloads come from their
// own pinned cache, which browsing never evicts; the browse cache keeps at most 600 entries.
const browseCovers = new CacheFirst({
  cacheName: COVER_CACHE,
  plugins: [
    {
      cacheWillUpdate: async ({ response }) => (response.status === 200 ? response : null),
    },
    {
      cacheDidUpdate: async () => {
        if (++coversSinceTrim >= COVER_TRIM_EVERY) await trimCovers();
      },
    },
  ],
});
registerRoute(
  ({ url, request }) =>
    request.method === "GET" && /^\/api\/items\/[^/]+\/cover$/.test(url.pathname),
  async (options) => {
    const pinned = await (await caches.open(PINNED_COVER_CACHE)).match(options.request);
    return pinned ?? browseCovers.handle(options);
  },
);

// Everything else under /api: network only. API data is never served from a cache by the worker.
// Downloads, streams and range requests are not intercepted at all (they hit the network directly).
// Neither are uploads (`/api/uploads/**`, phase 5) or any non-GET request: chunk PUTs go straight out.
// Google Drive (`/api/drive/**`, including the OAuth return, phase 6) is never intercepted either.
registerRoute(
  ({ url, request }) =>
    request.method === "GET" &&
    url.pathname.startsWith("/api/") &&
    !/^\/api\/uploads(\/|$)/.test(url.pathname) &&
    !/^\/api\/drive(\/|$)/.test(url.pathname) &&
    !/\/(download|stream|fetch)$/.test(url.pathname) &&
    !request.headers.has("range"),
  new NetworkOnly(),
);

// The new worker waits; the app asks it to take over with a toast.
sw.addEventListener("message", (event) => {
  if ((event.data as { type?: string } | null)?.type === "SKIP_WAITING") void sw.skipWaiting();
});
sw.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // Not awaited: fetches wait for activation, so a slow answer would hold the first page load.
      if (devMode.known === null) void devMode.refresh();
      await sw.clients.claim();
    })(),
  );
});

// ---- Background Fetch -------------------------------------------------------------------------

type BgFetchEvent = ExtendableEvent & BgEventLike;

const swDeps = {
  async prefetchCovers(rec: { detail: { id: string; coverHash: string | null } }) {
    await prefetchCovers(rec.detail);
  },
  async startNextBatch(
    rec: {
      userId: string;
      itemId: string;
      detail: {
        title: string;
        coverHash: string | null;
        id: string;
        files: { id: string; downloadPath: string }[];
      };
      files: { fileId: string; size: number; done: boolean }[];
    },
    batch: number,
  ): Promise<boolean> {
    const reg = sw.registration as unknown as {
      backgroundFetch?: {
        fetch(
          id: string,
          reqs: Request[],
          opts: { title: string; downloadTotal: number },
        ): Promise<unknown>;
      };
    };
    if (!reg.backgroundFetch) return false;
    const todo = batchFiles(rec.files, batch).filter((f) => !f.done);
    if (todo.length === 0) return false;
    const requests = todo.map((f) => {
      const path = rec.detail.files.find((x) => x.id === f.fileId)?.downloadPath ?? "";
      return new Request(`${sw.location.origin}${path}?bg=1`, {
        method: "GET",
        credentials: "same-origin",
      });
    });
    try {
      await reg.backgroundFetch.fetch(bgId(rec.userId, rec.itemId, batch), requests, {
        title: rec.detail.title,
        downloadTotal: todo.reduce((s, f) => s + f.size, 0),
      });
      await updateDownload(rec.userId, rec.itemId, (d) => {
        d.status = "downloading";
        d.bgId = bgId(rec.userId, rec.itemId, batch);
      });
      return true;
    } catch {
      return false;
    }
  },
  async openWindow(path: string) {
    const all = await sw.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = all.find((c) => new URL(c.url).origin === sw.location.origin);
    if (existing) {
      await existing.focus();
      if ("navigate" in existing)
        await (existing as WindowClient).navigate(path).catch(() => undefined);
    } else {
      await sw.clients.openWindow(path);
    }
  },
};

const musicSwDeps = {
  async prefetchCovers(rec: MusicDownloadRecord) {
    const t = musicCoverTargets(rec.kind, rec.snapshot);
    await prefetchCoverList(t.items, t.sizes);
  },
  async startNextBatch(rec: MusicDownloadRecord, batch: number): Promise<boolean> {
    const reg = sw.registration as unknown as {
      backgroundFetch?: {
        fetch(
          id: string,
          reqs: Request[],
          opts: { title: string; downloadTotal: number },
        ): Promise<unknown>;
      };
    };
    if (!reg.backgroundFetch) return false;
    const todo = rec.files.slice(batch * 4, batch * 4 + 4).filter((f) => !f.done);
    if (todo.length === 0) return false;
    const requests = todo.map(
      (f) =>
        new Request(`${sw.location.origin}${trackDownloadPath(f.trackId)}?bg=1`, {
          method: "GET",
          credentials: "same-origin",
        }),
    );
    const id = bgIdMusic(rec.userId, rec.kind, rec.targetId, batch);
    try {
      await reg.backgroundFetch.fetch(id, requests, {
        title: "title" in rec.snapshot ? rec.snapshot.title : rec.snapshot.name,
        downloadTotal: todo.reduce((s, f) => s + f.size, 0),
      });
      await updateMusicDownload(rec.userId, rec.kind, rec.targetId, (d) => {
        d.status = "downloading";
        d.bgId = id;
      });
      return true;
    } catch {
      return false;
    }
  },
};

const episodeSwDeps = {
  async prefetchCovers(rec: EpisodeDownloadRecord) {
    await prefetchCoverList(
      [{ id: rec.snapshot.episode.podcastId, coverHash: rec.snapshot.coverHash }],
      ["thumb", "full"],
    );
  },
};

/** Registration ids of episodes, books and albums/playlists differ; route to the right store. */
const isEpisodeRegEv = (ev: BgFetchEvent) => isEpisodeReg(ev.registration.id);
const isMusicReg = (ev: BgFetchEvent) =>
  !parseBgId(ev.registration.id) && !!parseBgIdMusic(ev.registration.id);

/**
 * Tell open windows a Background Fetch finished, failed or was aborted. The handlers above write
 * IndexedDB behind the page's back; without this an open app keeps showing stale progress, and a
 * download whose next batch the browser refused sits at "queued" until the app is reopened.
 */
async function notifyDownloadsChanged(): Promise<void> {
  const all = await sw.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const c of all) c.postMessage({ type: "DOWNLOADS_CHANGED" });
}
const thenNotify = (p: Promise<unknown>): Promise<void> =>
  p.finally(() => notifyDownloadsChanged().catch(() => undefined)).then(() => undefined);

/**
 * Tell the server's log that a Background Fetch failed (the page may be closed, so only the worker
 * can). Same body as the page's reports; never throws. Only the failure reason and the kind of
 * download are sent, not the registration id.
 */
async function reportBgFetchFail(event: BgFetchEvent): Promise<void> {
  try {
    const target = isEpisodeRegEv(event) ? "episode" : isMusicReg(event) ? "music" : "book";
    const reason = String(event.registration.failureReason || "unknown").slice(0, 100);
    await fetch("/api/client-errors", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-SoundBucket-Client": "web" },
      body: JSON.stringify({
        kind: "serviceworker",
        message: `Background Fetch failed: ${reason}`,
        page: "/service-worker",
        appVersion: String(version || "sw").slice(0, 64),
        context: { target, reason },
      }),
    });
  } catch {
    // best effort
  }
}

sw.addEventListener(
  "backgroundfetchsuccess" as string,
  ((event: BgFetchEvent) => {
    event.waitUntil(
      thenNotify(
        isEpisodeRegEv(event)
          ? handleEpisodeBgSuccess(event, episodeSwDeps)
          : isMusicReg(event)
            ? handleMusicBgSuccess(event, musicSwDeps)
            : handleBgSuccess(event, swDeps as never),
      ),
    );
  }) as EventListener,
);
sw.addEventListener(
  "backgroundfetchfail" as string,
  ((event: BgFetchEvent) => {
    event.waitUntil(
      thenNotify(
        isEpisodeRegEv(event)
          ? handleEpisodeBgFail(event)
          : isMusicReg(event)
            ? handleMusicBgFail(event)
            : handleBgFail(event),
      ).finally(() => reportBgFetchFail(event)),
    );
  }) as EventListener,
);
sw.addEventListener(
  "backgroundfetchabort" as string,
  ((event: BgFetchEvent) => {
    event.waitUntil(
      thenNotify(
        isEpisodeRegEv(event)
          ? handleEpisodeBgAbort(event)
          : isMusicReg(event)
            ? handleMusicBgAbort(event)
            : handleBgAbort(event),
      ),
    );
  }) as EventListener,
);

// Auto-download while the app is closed, where Chrome allows periodic sync (minimum 12 h).
sw.addEventListener(
  "periodicsync" as string,
  ((event: ExtendableEvent & { tag?: string }) => {
    if (event.tag === PERIODIC_TAG) event.waitUntil(autoDownloadInSw());
  }) as EventListener,
);

async function autoDownloadInSw(): Promise<void> {
  const last = await getMeta<{ id: string }>("lastUser").catch(() => undefined);
  if (!last) return;
  const conn = (navigator as unknown as { connection?: { type?: string; saveData?: boolean } })
    .connection;
  const wifiOnly = (await getMeta<boolean>("wifiOnly").catch(() => undefined)) ?? true;
  const json = async <T>(path: string): Promise<T> => {
    const res = await fetch(path, {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(String(res.status));
    return (await res.json()) as T;
  };
  const reg = sw.registration as unknown as {
    backgroundFetch?: {
      fetch(
        id: string,
        reqs: Request[],
        o: { title: string; downloadTotal: number },
      ): Promise<unknown>;
    };
  };
  await runAutoDownload({
    userId: last.id,
    online: () => navigator.onLine,
    networkOk: () => networkGate(wifiOnly, conn) === "ok",
    spaceOk: async () => true,
    episodesOf: async (id) =>
      (
        await json<{ episodes: EpisodeSummary[] }>(
          `/api/podcasts/${encodeURIComponent(id)}/episodes?sort=newest&limit=30`,
        )
      ).episodes,
    episode: (id) => json<EpisodeDetail>(`/api/episodes/${encodeURIComponent(id)}`),
    showInfo: async (id) => {
      const p = await json<PodcastDetail>(`/api/podcasts/${encodeURIComponent(id)}`);
      return { title: p.title, coverHash: p.coverHash, keepVideo: p.keepVideo };
    },
    records: () => [],
    start: async (ep, o) => {
      // The worker only handles plain audio episodes; a video episode waits for the app to open.
      if (ep.mediaKind === "video" || !reg.backgroundFetch) return;
      const rec: EpisodeDownloadRecord = {
        userId: last.id,
        episodeId: ep.id,
        status: "downloading",
        via: "bgfetch",
        bgId: bgIdEpisode(last.id, ep.id),
        file: { size: ep.enclosureSize ?? 0, bytesDone: 0, done: false },
        snapshot: { episode: ep, showTitle: o.showTitle, coverHash: o.coverHash },
        bytesTotal: ep.enclosureSize ?? 0,
        audioOnly: true,
        auto: true,
        addedAt: Date.now(),
      };
      if (await getEpisodeDownload(last.id, ep.id)) return;
      await putEpisodeDownload(rec);
      await reg.backgroundFetch.fetch(
        rec.bgId as string,
        [
          new Request(`${sw.location.origin}${episodeFetchPath(ep.id, { bg: true })}`, {
            credentials: "same-origin",
          }),
        ],
        { title: ep.title, downloadTotal: rec.file.size },
      );
    },
    remove: async () => {},
  });
}
sw.addEventListener(
  "backgroundfetchclick" as string,
  ((event: ExtendableEvent) => {
    event.waitUntil(handleBgClick(swDeps));
  }) as EventListener,
);
