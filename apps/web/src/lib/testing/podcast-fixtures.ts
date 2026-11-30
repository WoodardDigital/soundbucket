import type {
  EpisodeDetail,
  EpisodeSummary,
  PodcastDetail,
  PodcastSummary,
} from "@soundbucket/api";

export function episode(over: Partial<EpisodeSummary> = {}): EpisodeSummary {
  return {
    kind: "episode",
    id: "e1",
    podcastId: "p1",
    podcastTitle: "Field Notes",
    libraryId: "l9",
    title: "The lighthouse keepers",
    pubDate: Date.now(),
    durationMs: 46 * 60_000,
    mediaKind: "audio",
    season: null,
    number: null,
    type: "full",
    explicit: false,
    preserved: false,
    pinned: false,
    canDownload: true,
    coverHash: null,
    progress: null,
    ...over,
  };
}

export function episodeDetail(over: Partial<EpisodeDetail> = {}): EpisodeDetail {
  return {
    ...episode(),
    description: "Two keepers, one lamp.",
    enclosureSize: 3000,
    preserveState: "none",
    canPin: false,
    ...over,
  };
}

export function show(over: Partial<PodcastSummary> = {}): PodcastSummary {
  return {
    kind: "podcast",
    id: "p1",
    libraryId: "l9",
    title: "Field Notes",
    author: "Ann",
    coverHash: null,
    storageMode: "stream",
    episodeCount: 12,
    unplayedCount: 3,
    latestEpisodeAt: Date.now(),
    followed: true,
    feedStatus: "ok",
    lastPolledAt: Date.now(),
    addedAt: 1,
    ...over,
  };
}

export function showDetail(over: Partial<PodcastDetail> = {}): PodcastDetail {
  return {
    ...show(),
    description: "Stories from the coast.",
    siteUrl: "https://example.org",
    language: "en",
    explicit: false,
    retention: { kind: "all", value: null },
    keepVideo: false,
    canManage: false,
    canDownload: true,
    preservedCount: 0,
    storageFullCount: null,
    feedUrl: null,
    lastError: null,
    consecutiveFailures: null,
    nextPollAt: null,
    pollIntervalMinutes: null,
    ...over,
  };
}

export const podcastLib = (over: Record<string, unknown> = {}) => ({
  id: "l9",
  name: "Podcasts",
  kind: "podcast",
  role: "listener",
  canDownload: true,
  ...over,
});
