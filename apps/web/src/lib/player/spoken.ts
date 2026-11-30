/**
 * The spoken-audio target shared by books and podcast episodes (4b.5). The engine plays a
 * `SpokenTarget`: one position, per-target speed, sleep timer, skip back and forward, LWW progress.
 * The adapters are pure.
 */
import type { Chapter, EpisodeDetail, ItemDetail, ItemFile } from "@soundbucket/api";
import { coverUrl } from "../api/client";
import { authorsLine } from "../format";

export type TargetType = "book" | "episode";

export interface SpokenProgress {
  positionMs: number;
  isFinished: boolean;
  updatedAt: number;
}

export interface SpokenTarget {
  targetType: TargetType;
  id: string;
  title: string;
  /** Authors for a book, the show name for an episode. */
  subtitle: string;
  durationMs: number;
  /** `full` cover URL, or null (typographic placeholder). */
  coverUrl: string | null;
  files: ItemFile[];
  chapters: Chapter[];
  /** Key of the per-device speed row: a book id, or `show:<podcastId>`. */
  speedKey: string;
  progress: SpokenProgress | null;
  book?: ItemDetail;
  episode?: EpisodeDetail;
  /** Episodes: the show the episode belongs to. */
  showId?: string;
  showTitle?: string;
  mediaKind?: "audio" | "video";
}

export const showSpeedKey = (podcastId: string) => `show:${podcastId}`;

export function bookTarget(detail: ItemDetail): SpokenTarget {
  return {
    targetType: "book",
    id: detail.id,
    title: detail.title,
    subtitle: authorsLine(detail.authors),
    durationMs: detail.durationMs,
    coverUrl: coverUrl(detail.id, detail.coverHash, "full"),
    files: detail.files,
    chapters: detail.chapters,
    speedKey: detail.id,
    progress: detail.progress,
    book: detail,
  };
}

/** An episode has one file and no chapters. `showCoverHash` falls back to the episode's own. */
export function episodeTarget(ep: EpisodeDetail, showCoverHash?: string | null): SpokenTarget {
  const durationMs = ep.durationMs ?? ep.progress?.durationMs ?? 0;
  return {
    targetType: "episode",
    id: ep.id,
    title: ep.title,
    subtitle: ep.podcastTitle,
    durationMs,
    coverUrl: coverUrl(ep.podcastId, showCoverHash ?? ep.coverHash, "full"),
    files: [
      {
        id: ep.id,
        idx: 0,
        offsetMs: 0,
        durationMs,
        size: ep.enclosureSize ?? 0,
        mime: null,
        codec: null,
        bitrate: null,
        downloadPath: `/api/episodes/${ep.id}/fetch?dl=1`,
      },
    ],
    chapters: [],
    speedKey: showSpeedKey(ep.podcastId),
    progress: ep.progress,
    episode: ep,
    showId: ep.podcastId,
    showTitle: ep.podcastTitle,
    mediaKind: ep.mediaKind,
  };
}

export interface ResumeCandidate {
  positionMs: number;
  isFinished: boolean;
  at: number;
}

/**
 * Freshest of server, local store and queued write (by time); a finished target restarts from 0.
 * Generalises the book `resumePosition` (phase 2).
 */
export function freshestResume(
  server: ResumeCandidate | null,
  local: ResumeCandidate | null,
  queued: ResumeCandidate | null,
): number {
  let best = server;
  for (const c of [local, queued]) if (c && (!best || c.at > best.at)) best = c;
  if (!best || best.isFinished) return 0;
  return best.positionMs;
}

/** Playback source choice for one episode (4b.5), pure. */
export type EpisodeSourcePick =
  | { kind: "opfs" }
  | { kind: "url"; url: string; via: "presigned" | "direct" | "proxy" };

export function pickEpisodeSource(
  downloaded: boolean,
  stream: { source: "presigned" | "direct" | "proxy"; url: string; fallbackUrl: string } | null,
  forceProxy: boolean,
): EpisodeSourcePick | null {
  if (downloaded) return { kind: "opfs" };
  if (!stream) return null;
  if (forceProxy) return { kind: "url", url: stream.fallbackUrl, via: "proxy" };
  return { kind: "url", url: stream.url, via: stream.source };
}

/** The proxy is tried once per episode when direct playback fails or stalls. */
export const METADATA_TIMEOUT_MS = 12_000;
export function canFallBackToProxy(
  via: "presigned" | "direct" | "proxy" | null,
  alreadyFellBack: boolean,
): boolean {
  return !alreadyFellBack && via !== "proxy" && via !== null;
}
