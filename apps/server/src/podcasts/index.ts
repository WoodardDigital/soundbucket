/** Wires the podcast modules together (phase 4). */
import { statSync } from "node:fs";
import { join } from "node:path";
import { createSecrets, type Secrets } from "../auth/crypto.js";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import type { YoutubeBackendId } from "../db/schema.js";
import type { Logger } from "../lib/logger.js";
import type { MinIntervalLimiter } from "../lib/ratelimit-min-interval.js";
import type { Metrics } from "../metrics.js";
import { DownloadLimiter } from "../playback/limiter.js";
import { createSkipService, type SkipService } from "../skip/service.js";
import { createSponsorBlock, type SponsorBlock } from "../skip/sponsorblock.js";
import type { ObjectStore } from "../storage/s3.js";
import type { YoutubeBackend } from "../youtube/backend.js";
import {
  COVER_REDIRECT_SUFFIXES,
  createYoutube,
  type Youtube,
  type YoutubeDeps,
  type YtdlpRunner,
} from "../youtube/index.js";
import { RELEASE_ALLOW_HOSTS, RELEASE_REDIRECT_SUFFIXES } from "../youtube/ytdlp.js";
import { createDiscover, type Discover } from "./discover.js";
import { type DownloadLimits, errText, type PodcastEnv } from "./env.js";
import { AudioCache, type AudioCacheDeps } from "./extract.js";
import { createPoller, type Poller } from "./poller.js";
import { createPreserve, type Preserve, type PreserveOptions } from "./preserve.js";
import { createPodcastQueries, type PodcastQueries } from "./query.js";
import {
  createSafeFetch,
  type FetchObserver,
  type Resolver,
  type SafeFetch,
  type Transport,
} from "./safe-fetch.js";
import { createPodcastService, type PodcastService, type ServiceOptions } from "./service.js";
import { userAgentFor } from "./ssrf.js";

export interface PodcastsDeps {
  db: Db;
  config: Config;
  store: ObjectStore;
  /** Drive podcast libraries: the store of one library, or null (Drive off). */
  driveStore?: PodcastEnv["driveStore"];
  logger: Logger;
  metrics: Metrics;
  version: string;
  now?: () => number;
  random?: () => number;
  /** Test seams: the fake resolver and transport of `safeFetch`. */
  resolver?: Resolver;
  transport?: Transport;
  preserve?: PreserveOptions;
  /** Test seams: shorter download limits and a smaller audio-cache build pool. */
  downloadLimits?: Partial<DownloadLimits>;
  cache?: Pick<AudioCacheDeps, "maxConcurrent" | "headroomBytes">;
  service?: ServiceOptions;
  /** Test seam: the process-wide discovery limiter (default one call per 3 s). */
  discoverLimiter?: MinIntervalLimiter;
  /** Sealed secrets (YouTube cookies). Default: derived from the configured secret key. */
  secrets?: Secrets;
  /** Test seam: every yt-dlp invocation (default: a real, shell-less `spawn`). */
  ytdlpRunner?: YtdlpRunner;
  /** Test seams: how long a remote resolve/listing waits for a worker, and the sleep of worker polls. */
  youtubeListWaitMs?: number;
  youtubeSleep?: (ms: number) => Promise<void>;
  /** Test seams: the local yt-dlp concurrency gate and the worker upload throughput rule. */
  youtubeLocalGate?: YoutubeDeps["localGate"];
  youtubeWorkerUpload?: YoutubeDeps["workerUpload"];
  /** Test seam: YouTube backends by id. */
  youtubeBackends?: Partial<Record<YoutubeBackendId, YoutubeBackend>>;
}

export interface PodcastsApi {
  env: PodcastEnv;
  fetch: SafeFetch;
  queries: PodcastQueries;
  service: PodcastService;
  preserve: Preserve;
  poller: Poller;
  cache: AudioCache;
  discover: Discover;
  /** Skip segments (Stage 1 of the YouTube and ad-skip spec): member-facing service and the SponsorBlock lookup. */
  skip: SkipService;
  sponsorblock: SponsorBlock;
  /** YouTube sources (Stage 2): off until an admin enables them. */
  youtube: Youtube;
  /** Per-user cap of concurrent playback proxy streams. */
  playbackLimiter: DownloadLimiter;
  /** Scheduled job: poll what is due, then retention sweep, then the preserve queue. */
  runPass(): Promise<void>;
  /** Daily tick: audio-cache expiry and the retention sweep. */
  housekeeping(): Promise<void>;
  /** Startup: `running` preserve work goes back to `queued`. */
  recoverInterrupted(): number;
  /** Wait for background work (tests and shutdown). */
  idle(): Promise<void>;
}

export function createPodcasts(deps: PodcastsDeps): PodcastsApi {
  const { config, metrics } = deps;
  const now = deps.now ?? Date.now;
  const observer: FetchObserver = {
    fetch: (purpose, outcome) => metrics.podcastFetch.inc({ purpose, outcome }),
    bytes: (purpose, n) => metrics.podcastFetchBytes.inc({ purpose }, n),
    blocked: (stage) => metrics.podcastSsrfBlocked.inc({ stage }),
  };
  const fetch = createSafeFetch({
    allow: config.podcasts.allowHosts,
    userAgent: userAgentFor(deps.version),
    resolver: deps.resolver,
    transport: deps.transport,
    observer,
  });
  // SponsorBlock: https only, same SSRF policy and allow-list, and only the configured host (a
  // redirect elsewhere is refused).
  const sponsorFetch = createSafeFetch({
    allow: config.podcasts.allowHosts,
    userAgent: userAgentFor(deps.version),
    resolver: deps.resolver,
    transport: deps.transport,
    observer,
    httpsOnly: true,
    allowHosts: [new URL(config.skip.sponsorblockUrl).hostname],
  });
  const env: PodcastEnv = {
    db: deps.db,
    fetch,
    logger: deps.logger,
    metrics,
    now,
    random: deps.random ?? Math.random,
    cfg: config.podcasts,
    dirs: { tmp: config.tmpDir, data: config.dataDir, art: config.artDir },
    tools: {
      ffprobePath: config.scan.ffprobePath,
      ffmpegPath: config.scan.ffmpegPath,
      timeoutMs: config.podcasts.extractTimeoutSeconds * 1000,
    },
    version: deps.version,
    downloadLimits: deps.downloadLimits,
    store: deps.store,
    driveStore: deps.driveStore,
  };
  const skip = createSkipService({ db: deps.db, cfg: config.skip, metrics, now });
  const sponsorblock = createSponsorBlock({
    db: deps.db,
    fetch: sponsorFetch,
    cfg: config.skip,
    logger: deps.logger,
    metrics,
    now,
  });
  // yt-dlp updates: the release host only (github.com, its asset CDN as a redirect target).
  const releaseFetch = createSafeFetch({
    allow: config.podcasts.allowHosts,
    userAgent: userAgentFor(deps.version),
    resolver: deps.resolver,
    transport: deps.transport,
    observer,
    httpsOnly: true,
    httpsOnlyStrict: true,
    allowHosts: RELEASE_ALLOW_HOSTS,
    redirectHostSuffixes: RELEASE_REDIRECT_SUFFIXES,
  });
  const queries = createPodcastQueries({ db: deps.db, now });
  const preserve = createPreserve(env, deps.preserve);
  const youtube = createYoutube({
    db: deps.db,
    env,
    config,
    secrets: deps.secrets ?? createSecrets(config.secretKey),
    preserve,
    logger: deps.logger,
    metrics,
    now,
    random: deps.random ?? Math.random,
    runner: deps.ytdlpRunner,
    backends: deps.youtubeBackends,
    fetchRelease: releaseFetch,
    // Invidious: bound to the one configured host, https only; a LAN instance needs the env allow-list.
    invidiousFetch: (origin) =>
      createSafeFetch({
        allow: config.podcasts.allowHosts,
        userAgent: userAgentFor(deps.version),
        resolver: deps.resolver,
        transport: deps.transport,
        observer,
        httpsOnly: true,
        allowHosts: [new URL(origin).hostname],
      }),
    // Covers of YouTube sources: the cover's own host, https only, redirects to YouTube's image hosts.
    coverFetch: (host) =>
      createSafeFetch({
        allow: config.podcasts.allowHosts,
        userAgent: userAgentFor(deps.version),
        resolver: deps.resolver,
        transport: deps.transport,
        observer,
        httpsOnly: true,
        allowHosts: [host],
        redirectHostSuffixes: COVER_REDIRECT_SUFFIXES,
      }),
    listWaitMs: deps.youtubeListWaitMs,
    sleep: deps.youtubeSleep,
    localGate: deps.youtubeLocalGate,
    workerUpload: deps.youtubeWorkerUpload,
  });
  sponsorblock.setSource(youtube.skipSource);
  const poller = createPoller(env, {
    afterPoll(itemId) {
      preserve.evaluateFeed(itemId);
      preserve.kick();
    },
  });
  const cache = new AudioCache({
    dir: join(config.dataDir, "podcast-cache"),
    tmpDir: config.tmpDir,
    maxBytes: config.podcasts.cacheMb * 1024 * 1024,
    maxEpisodeBytes: config.podcasts.maxEpisodeMb * 1024 * 1024,
    tools: env.tools,
    fetch,
    now,
    downloadLimits: deps.downloadLimits,
    ...deps.cache,
  });
  const service = createPodcastService(env, { poller, preserve, cache, youtube }, deps.service);
  const discover = createDiscover(env, { fetch, limiter: deps.discoverLimiter });
  try {
    statSync(join(config.dataDir, "podcast-cache"));
    void cache.refreshSize();
  } catch {
    // no cache directory yet
  }
  metrics.setPodcastStats(() => ({ ...queries.stats(), audioCacheBytes: cache.bytes }));

  return {
    env,
    fetch,
    queries,
    service,
    preserve,
    poller,
    cache,
    discover,
    skip,
    sponsorblock,
    youtube,
    playbackLimiter: new DownloadLimiter(config.podcasts.proxyMaxPerUser, 1),
    async runPass() {
      if (!config.podcasts.enabled) return;
      await poller.runPass();
      try {
        await youtube.runPass(); // lists due YouTube sources; nothing at all while YouTube is off
      } catch (e) {
        deps.logger.error({ err: errText(e) }, "youtube pass failed");
      }
      await preserve.sweep();
      preserve.kick();
      try {
        await sponsorblock.runPass(); // only looks up videos of YouTube-sourced episodes
      } catch (e) {
        deps.logger.error({ err: errText(e) }, "sponsorblock pass failed");
      }
    },
    async housekeeping() {
      if (!config.podcasts.enabled) return;
      try {
        await cache.housekeeping();
        await preserve.sweep();
        sponsorblock.purge(now());
      } catch (e) {
        deps.logger.error({ err: errText(e) }, "podcast housekeeping failed");
      }
    },
    recoverInterrupted: () => preserve.recoverInterrupted(),
    async idle() {
      await service.idle();
      await preserve.idle();
      await cache.idle();
    },
  };
}
