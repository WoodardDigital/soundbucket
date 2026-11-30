/**
 * Liked Songs as a playlist-shaped snapshot (Phase 8b.4), so it downloads like a playlist: the
 * download record is `{kind: "playlist", targetId: "liked"}` and its staleness is the list's
 * `updatedAt`. At most LIKED_SNAPSHOT_MAX songs (the same cap as playing Liked Songs).
 */
import type { PlaylistDetail, TrackSummary } from "@soundbucket/api";
import { api } from "../api/client";

export const LIKED_ID = "liked";
export const LIKED_SNAPSHOT_MAX = 1000;
const PAGE = 200;

/** Read the liked list (newest like first) from the server, up to LIKED_SNAPSHOT_MAX songs. */
export async function loadLikedDetail(signal?: AbortSignal): Promise<PlaylistDetail> {
  const tracks: TrackSummary[] = [];
  let total = Infinity;
  let updatedAt = 0;
  let unavailableCount = 0;
  while (tracks.length < Math.min(total, LIKED_SNAPSHOT_MAX)) {
    const limit = Math.min(PAGE, LIKED_SNAPSHOT_MAX - tracks.length);
    const r = await api.listLikes({ limit, offset: tracks.length }, signal);
    if (tracks.length === 0) {
      updatedAt = r.updatedAt ?? 0;
      unavailableCount = r.unavailableCount;
    }
    total = r.total;
    tracks.push(...r.tracks);
    if (r.tracks.length < limit) break;
  }
  return {
    id: LIKED_ID,
    name: "Liked Songs",
    kind: "liked",
    trackCount: tracks.length,
    durationMs: tracks.reduce((s, t) => s + t.durationMs, 0),
    updatedAt,
    createdAt: 0,
    unavailableCount,
    unavailableIds: [],
    tracks,
  };
}
