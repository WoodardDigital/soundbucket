/** Wires the podcast modules together (phase 4). */
import { statSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import type { Logger } from "../lib/logger.js";
import type { MinIntervalLimiter } from "../lib/ratelimit-min-interval.js";
import type { Metrics } from "../metrics.js";
import { DownloadLimiter } from "../playback/limiter.js";
import { createSkipService, type SkipService } from "../skip/service.js";
import { createSponsorBlock, type SponsorBlock } from "../skip/sponsorblock.js";
import type { ObjectStore } from "../storage/s3.js";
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
  // SponsorBlock is the only other outbound caller: https only, same SSRF policy and allow-list.
  const sponsorFetch = createSafeFetch({
    allow: config.podcasts.allowHosts,
    userAgent: userAgentFor(deps.version),
    resolver: deps.resolver,
    transport: deps.transport,
    observer,
    httpsOnly: true,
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
  const queries = createPodcastQueries({ db: deps.db, now });
  const preserve = createPreserve(env, deps.preserve);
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
  const service = createPodcastService(env, { poller, preserve, cache }, deps.service);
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
    playbackLimiter: new DownloadLimiter(config.podcasts.proxyMaxPerUser, 1),
    async runPass() {
      if (!config.podcasts.enabled) return;
      await poller.runPass();
      await preserve.sweep();
      preserve.kick();
      try {
        await sponsorblock.runPass(); // nothing to look up until Stage 2 supplies a source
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
