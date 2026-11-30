/**
 * Auto-download of the newest unplayed episodes of a show (4b.7). Per show, per device: the `meta` key
 * `podcastAuto:<userId>:<podcastId>` holds `off | 1 | 3` (default off). Framework-free: the page and the
 * service worker (`periodicsync` tag `podcast-auto`) both run it. The planner is pure.
 */
import type { EpisodeDetail, EpisodeSummary } from "@soundbucket/api";
import { type EpisodeDownloadRecord, getDb, getMeta, setMeta } from "./idb";

export type AutoSetting = "off" | "1" | "3";
export const AUTO_SETTINGS: { value: AutoSetting; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "1", label: "Latest 1" },
  { value: "3", label: "Latest 3" },
];
/** At most this many auto-downloaded episodes live on a device. */
export const AUTO_CAP = 20;
export const PERIODIC_TAG = "podcast-auto";
export const PERIODIC_MIN_MS = 12 * 3600_000;

export const autoKey = (userId: string, podcastId: string) => `podcastAuto:${userId}:${podcastId}`;
export const dismissedKey = (userId: string, podcastId: string) =>
  `podcastDismissed:${userId}:${podcastId}`;

export function autoLimit(s: AutoSetting): number {
  return s === "1" ? 1 : s === "3" ? 3 : 0;
}

export async function getAutoSetting(userId: string, podcastId: string): Promise<AutoSetting> {
  const v = await getMeta<AutoSetting>(autoKey(userId, podcastId));
  return v === "1" || v === "3" ? v : "off";
}
export async function setAutoSetting(
  userId: string,
  podcastId: string,
  v: AutoSetting,
): Promise<void> {
  await setMeta(autoKey(userId, podcastId), v);
}

export async function getDismissed(userId: string, podcastId: string): Promise<string[]> {
  return (await getMeta<string[]>(dismissedKey(userId, podcastId))) ?? [];
}
/** The user removed this episode by hand: auto-download never fetches it again. */
export async function dismissEpisode(
  userId: string,
  podcastId: string,
  episodeId: string,
): Promise<void> {
  const cur = await getDismissed(userId, podcastId);
  if (cur.includes(episodeId)) return;
  await setMeta(dismissedKey(userId, podcastId), [...cur, episodeId].slice(-500));
}

/** Podcast ids with auto-download switched on for this user. */
export async function listAutoShows(
  userId: string,
): Promise<{ podcastId: string; setting: AutoSetting }[]> {
  const rows = await (await getDb()).getAll("meta");
  const prefix = `podcastAuto:${userId}:`;
  const out: { podcastId: string; setting: AutoSetting }[] = [];
  for (const r of rows) {
    if (!r.key.startsWith(prefix)) continue;
    const setting = r.value as AutoSetting;
    if (setting === "1" || setting === "3")
      out.push({ podcastId: r.key.slice(prefix.length), setting });
  }
  return out;
}

export interface AutoPlanInput {
  setting: AutoSetting;
  /** The show's episodes, newest first (as the server lists them). */
  episodes: EpisodeSummary[];
  /** Download records of this show (any state). */
  records: EpisodeDownloadRecord[];
  dismissed: string[];
  /** Auto-downloaded episodes already on the device, all shows. */
  autoTotal: number;
  online: boolean;
  /** Wi-Fi-only gate passed (always respected). */
  networkOk: boolean;
  spaceOk: boolean;
  cap?: number;
}

export interface AutoPlan {
  fetch: EpisodeSummary[];
  drop: string[];
  reason?: "off" | "offline" | "network" | "space";
}

const isPlayed = (e: EpisodeSummary) => e.progress?.isFinished === true;
const inProgress = (e: EpisodeSummary) =>
  !!e.progress && !e.progress.isFinished && e.progress.positionMs > 0;

/**
 * Newest N unplayed episodes not yet downloaded and never removed by hand, capped at AUTO_CAP per
 * device; and the older auto-downloaded copies the newest N have superseded (never one in progress).
 * Never runs offline, never ignores Wi-Fi-only or the space check.
 */
export function planAutoDownload(i: AutoPlanInput): AutoPlan {
  const n = autoLimit(i.setting);
  if (n === 0) return { fetch: [], drop: [], reason: "off" };
  if (!i.online) return { fetch: [], drop: [], reason: "offline" };
  if (!i.networkOk) return { fetch: [], drop: [], reason: "network" };
  if (!i.spaceOk) return { fetch: [], drop: [], reason: "space" };
  const have = new Set(i.records.map((r) => r.episodeId));
  const dismissed = new Set(i.dismissed);
  const newest = i.episodes.filter((e) => e.type !== "trailer").slice(0, n);
  const wanted = i.episodes
    .filter((e) => !isPlayed(e) && !have.has(e.id) && !dismissed.has(e.id))
    .filter((e) => newest.some((x) => x.id === e.id));
  const keep = new Set(newest.map((e) => e.id));
  const byId = new Map(i.episodes.map((e) => [e.id, e]));
  const drop = i.records
    .filter((r) => r.auto && r.status === "complete" && !keep.has(r.episodeId))
    .filter((r) => {
      const e = byId.get(r.episodeId);
      return e ? !inProgress(e) && !isPlayed(e) : false;
    })
    .map((r) => r.episodeId);
  const room = Math.max(0, (i.cap ?? AUTO_CAP) - (i.autoTotal - drop.length));
  return { fetch: wanted.slice(0, room), drop };
}

export interface AutoDeps {
  userId: string;
  online(): boolean;
  networkOk(): boolean;
  /** Free space is enough for roughly `bytes` (best effort; true when unknown). */
  spaceOk(bytes: number): Promise<boolean>;
  episodesOf(podcastId: string): Promise<EpisodeSummary[]>;
  episode(id: string): Promise<EpisodeDetail>;
  showInfo(
    podcastId: string,
  ): Promise<{ title: string; coverHash: string | null; keepVideo: boolean }>;
  records(): EpisodeDownloadRecord[];
  start(
    ep: EpisodeDetail,
    opts: { showTitle: string; coverHash: string | null; keepVideo: boolean; auto: boolean },
  ): Promise<void>;
  remove(episodeId: string): Promise<void>;
}

/** One pass over every show with auto-download on. Returns the ids it started. Never throws. */
export async function runAutoDownload(deps: AutoDeps): Promise<string[]> {
  const started: string[] = [];
  if (!deps.online()) return started;
  let shows: { podcastId: string; setting: AutoSetting }[] = [];
  try {
    shows = await listAutoShows(deps.userId);
  } catch {
    return started;
  }
  for (const s of shows) {
    try {
      const episodes = await deps.episodesOf(s.podcastId);
      const all = deps.records();
      const mine = all.filter((r) => r.snapshot.episode.podcastId === s.podcastId);
      const plan = planAutoDownload({
        setting: s.setting,
        episodes,
        records: mine,
        dismissed: await getDismissed(deps.userId, s.podcastId),
        autoTotal: all.filter((r) => r.auto && r.status === "complete").length,
        online: deps.online(),
        networkOk: deps.networkOk(),
        spaceOk: await deps.spaceOk(0),
      });
      for (const id of plan.drop) await deps.remove(id);
      if (plan.fetch.length === 0) continue;
      const info = await deps.showInfo(s.podcastId);
      for (const e of plan.fetch) {
        const detail = await deps.episode(e.id);
        await deps.start(detail, {
          showTitle: info.title,
          coverHash: info.coverHash,
          keepVideo: info.keepVideo,
          auto: true,
        });
        started.push(e.id);
      }
    } catch {
      // one show failing never stops the others
    }
  }
  return started;
}
