/**
 * Podcast and episode reads (phase 4 spec 4a.10, 4a.12). Every query is scoped to the caller's
 * accessible podcast libraries inside the SQL; nothing here returns a bucket, key, ETag or prefix.
 */
import type {
  EpisodeDetail,
  EpisodeSummary,
  FeedStatus,
  PodcastDetail,
  PodcastSummary,
} from "@soundbucket/api";
import { type SQL, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import type { LibraryRole } from "../db/schema.js";
import { ftsQuery } from "../items/search.js";
import { DAY_MS } from "./env.js";
import { EPISODE_VISIBLE, PODCAST_VISIBLE } from "./visibility.js";

/** Unplayed window (30 days) and cap (newest 50): constants, not settings. */
export const UNPLAYED_WINDOW_MS = 30 * DAY_MS;
export const UNPLAYED_CAP = 50;
export const unplayedWindowStart = (now: number): number => now - UNPLAYED_WINDOW_MS;

export interface PodcastScope {
  /** Accessible podcast libraries (already narrowed to one `library` filter, if any). */
  libraryIds: string[];
  grants: Map<string, { role: LibraryRole; canDownload: boolean }>;
}

const list = (ids: string[]) =>
  sql.join(
    ids.map((i) => sql`${i}`),
    sql`, `,
  );

interface PodcastRow {
  id: string;
  library_id: string;
  title: string;
  added_at: number;
  author: string | null;
  storage_mode: "stream" | "preserve";
  feed_status: FeedStatus;
  last_polled_at: number | null;
  cover_hash: string | null;
  episode_count: number;
  latest: number | null;
  unplayed: number;
  followed: number;
  description: string | null;
  site_url: string | null;
  language: string | null;
  explicit: number;
  retention_kind: "all" | "last_n" | "days";
  retention_value: number | null;
  keep_video: number;
  feed_url: string;
  last_error: string | null;
  consecutive_failures: number;
  next_poll_at: number | null;
  poll_interval_minutes: number;
  preserved_count: number;
  added_by: string | null;
  storage_full_count: number;
}

interface EpisodeRow {
  id: string;
  podcast_item_id: string;
  podcast_title: string;
  library_id: string;
  title: string;
  pub_date: number;
  duration_ms: number | null;
  media_kind: "audio" | "video";
  season: number | null;
  number: number | null;
  episode_type: "full" | "trailer" | "bonus";
  explicit: number;
  pinned: number;
  preserved: number;
  cover_hash: string | null;
  description: string | null;
  enclosure_size: number | null;
  file_id: string | null;
  preserve_state: "none" | "queued" | "running" | "done" | "failed";
  pr_position: number | null;
  pr_duration: number | null;
  pr_finished: number | null;
  pr_updated: number | null;
}

export interface EpisodeListQuery {
  sort?: "newest" | "oldest";
  filter?: "all" | "unplayed";
  followed?: boolean;
  unplayed?: boolean;
  limit: number;
  offset: number;
}

export interface PodcastListQuery {
  followed?: boolean;
  q?: string;
  limit: number;
  offset: number;
}

export function createPodcastQueries(deps: { db: Db; now: () => number }) {
  const { db } = deps;

  const canManage = (s: PodcastScope, lib: string) => s.grants.get(lib)?.role === "library_admin";
  const canDownload = (s: PodcastScope, lib: string) => s.grants.get(lib)?.canDownload ?? false;

  const PODCAST_COLS = (
    userId: string,
    now: number,
  ) => sql`items.id, items.library_id, items.title, items.added_at,
    pc.author, pc.storage_mode, pc.feed_status, pc.last_polled_at, a.hash AS cover_hash,
    (SELECT count(*) FROM episodes ec WHERE ec.podcast_item_id = items.id) AS episode_count,
    (SELECT max(el.pub_date) FROM episodes el WHERE el.podcast_item_id = items.id) AS latest,
    (SELECT count(*) FROM (SELECT ew.id FROM episodes ew WHERE ew.podcast_item_id = items.id AND ew.pub_date >= ${unplayedWindowStart(now)} ORDER BY ew.pub_date DESC LIMIT ${UNPLAYED_CAP}) w LEFT JOIN progress wp ON wp.user_id = ${userId} AND wp.target_type = 'episode' AND wp.target_id = w.id WHERE wp.is_finished IS NOT 1) AS unplayed,
    EXISTS (SELECT 1 FROM podcast_follows pf WHERE pf.user_id = ${userId} AND pf.podcast_item_id = items.id) AS followed,
    pc.description, pc.site_url, pc.language, pc.explicit, pc.retention_kind, pc.retention_value, pc.keep_video,
    pc.feed_url, pc.last_error, pc.consecutive_failures, pc.next_poll_at, pc.poll_interval_minutes,
    (SELECT count(*) FROM episodes ep JOIN files pf2 ON pf2.id = ep.file_id WHERE ep.podcast_item_id = items.id AND pf2.missing_since IS NULL AND pf2.probe_status = 'ok') AS preserved_count,
    pc.added_by,
    (SELECT count(*) FROM episodes es WHERE es.podcast_item_id = items.id AND es.file_id IS NULL AND es.preserve_state = 'failed' AND es.preserve_error = 'storage_full') AS storage_full_count`;
  const PODCAST_FROM = sql`FROM items JOIN podcasts pc ON pc.item_id = items.id LEFT JOIN art a ON a.id = items.cover_art_id`;

  const summary = (r: PodcastRow): PodcastSummary => ({
    kind: "podcast",
    id: r.id,
    libraryId: r.library_id,
    title: r.title,
    author: r.author,
    coverHash: r.cover_hash,
    storageMode: r.storage_mode,
    episodeCount: r.episode_count,
    unplayedCount: r.unplayed,
    latestEpisodeAt: r.latest,
    followed: r.followed === 1,
    feedStatus: r.feed_status,
    lastPolledAt: r.last_polled_at,
    addedAt: r.added_at,
  });

  const detail = (r: PodcastRow, s: PodcastScope, userId: string): PodcastDetail => {
    // Library admins manage every feed; anyone else manages only the feeds they added.
    const manage = canManage(s, r.library_id) || r.added_by === userId;
    return {
      ...summary(r),
      description: r.description,
      siteUrl: r.site_url,
      language: r.language,
      explicit: r.explicit === 1,
      retention: { kind: r.retention_kind, value: r.retention_value },
      keepVideo: r.keep_video === 1,
      canManage: manage,
      canDownload: canDownload(s, r.library_id),
      preservedCount: r.preserved_count,
      storageFullCount: manage ? r.storage_full_count : null,
      // Manager only: the feed URL is a secret (private feeds carry a token).
      feedUrl: manage ? r.feed_url : null,
      lastError: manage ? r.last_error : null,
      consecutiveFailures: manage ? r.consecutive_failures : null,
      nextPollAt: manage ? r.next_poll_at : null,
      pollIntervalMinutes: manage ? r.poll_interval_minutes : null,
    };
  };

  const EP_COLS = sql`e.id, e.podcast_item_id, p.title AS podcast_title, p.library_id, e.title, e.pub_date,
    e.duration_ms, e.media_kind, e.season, e.number, e.episode_type, e.explicit, e.pinned, e.description,
    e.enclosure_size, e.file_id, e.preserve_state,
    (e.file_id IS NOT NULL AND f.missing_since IS NULL AND f.probe_status = 'ok') AS preserved,
    a.hash AS cover_hash,
    pr.position_ms AS pr_position, pr.duration_ms AS pr_duration, pr.is_finished AS pr_finished, pr.client_updated_at AS pr_updated`;
  const epFrom = (userId: string) =>
    sql`FROM episodes e JOIN items p ON p.id = e.podcast_item_id LEFT JOIN files f ON f.id = e.file_id LEFT JOIN art a ON a.id = p.cover_art_id LEFT JOIN progress pr ON pr.user_id = ${userId} AND pr.target_type = 'episode' AND pr.target_id = e.id`;

  const episodeSummary = (r: EpisodeRow, s: PodcastScope): EpisodeSummary => ({
    kind: "episode",
    id: r.id,
    podcastId: r.podcast_item_id,
    podcastTitle: r.podcast_title,
    libraryId: r.library_id,
    title: r.title,
    pubDate: r.pub_date,
    durationMs: r.duration_ms,
    mediaKind: r.media_kind,
    season: r.season,
    number: r.number,
    type: r.episode_type,
    explicit: r.explicit === 1,
    preserved: r.preserved === 1,
    pinned: r.pinned === 1,
    canDownload: canDownload(s, r.library_id),
    coverHash: r.cover_hash,
    preserveState: r.preserve_state,
    progress:
      r.pr_position === null
        ? null
        : {
            positionMs: r.pr_position,
            durationMs: r.pr_duration ?? 0,
            isFinished: r.pr_finished === 1,
            updatedAt: r.pr_updated ?? 0,
          },
  });

  const episodeDetail = (r: EpisodeRow, s: PodcastScope): EpisodeDetail => ({
    ...episodeSummary(r, s),
    description: r.description,
    enclosureSize: r.enclosure_size,
    preserveState: r.preserve_state,
    fileId: r.file_id,
    canPin: canManage(s, r.library_id),
  });

  const episodeScope = (s: PodcastScope) =>
    sql`p.library_id IN (${list(s.libraryIds)}) AND ${EPISODE_VISIBLE}`;

  function listEpisodesWhere(
    userId: string,
    s: PodcastScope,
    extra: SQL[],
    q: EpisodeListQuery,
    joins: SQL = sql``,
  ): { episodes: EpisodeSummary[]; total: number } {
    if (s.libraryIds.length === 0) return { episodes: [], total: 0 };
    const where = sql.join([episodeScope(s), ...extra], sql` AND `);
    const dir = q.sort === "oldest" ? sql`ASC` : sql`DESC`;
    const from = sql`${epFrom(userId)} ${joins}`;
    const rows = db.all<EpisodeRow>(
      sql`SELECT ${EP_COLS} ${from} WHERE ${where} ORDER BY e.pub_date ${dir}, e.id LIMIT ${q.limit} OFFSET ${q.offset}`,
    );
    const total = db.get<{ n: number }>(sql`SELECT count(*) AS n ${from} WHERE ${where}`)?.n ?? 0;
    return { episodes: rows.map((r) => episodeSummary(r, s)), total };
  }

  return {
    listPodcasts(
      userId: string,
      s: PodcastScope,
      q: PodcastListQuery,
    ): { podcasts: PodcastSummary[]; total: number } {
      if (s.libraryIds.length === 0) return { podcasts: [], total: 0 };
      const now = deps.now();
      const where: SQL[] = [
        sql`items.kind = 'podcast'`,
        sql`items.library_id IN (${list(s.libraryIds)})`,
        PODCAST_VISIBLE,
      ];
      if (q.followed) {
        where.push(
          sql`EXISTS (SELECT 1 FROM podcast_follows fq WHERE fq.user_id = ${userId} AND fq.podcast_item_id = items.id)`,
        );
      }
      const match = q.q !== undefined ? ftsQuery(q.q) : null;
      if (match) {
        where.push(
          sql`items.id IN (SELECT entity_id FROM podcast_search WHERE podcast_search MATCH ${match} AND entity_type = 'podcast')`,
        );
      }
      const whereSql = sql.join(where, sql` AND `);
      const order = q.followed
        ? sql`items.sort_title, items.id`
        : sql`followed DESC, items.sort_title, items.id`;
      const rows = db.all<PodcastRow>(
        sql`SELECT ${PODCAST_COLS(userId, now)} ${PODCAST_FROM} WHERE ${whereSql} ORDER BY ${order} LIMIT ${q.limit} OFFSET ${q.offset}`,
      );
      const total =
        db.get<{ n: number }>(sql`SELECT count(*) AS n ${PODCAST_FROM} WHERE ${whereSql}`)?.n ?? 0;
      return { podcasts: rows.map(summary), total };
    },

    getPodcast(userId: string, s: PodcastScope, id: string): PodcastDetail | null {
      if (s.libraryIds.length === 0) return null;
      const r = db.get<PodcastRow>(
        sql`SELECT ${PODCAST_COLS(userId, deps.now())} ${PODCAST_FROM} WHERE items.id = ${id} AND items.library_id IN (${list(s.libraryIds)}) AND ${PODCAST_VISIBLE}`,
      );
      return r ? detail(r, s, userId) : null;
    },

    /** Visible podcasts among `ids` (pinned Home tiles). */
    podcastsByIds(userId: string, s: PodcastScope, ids: string[]): PodcastSummary[] {
      if (s.libraryIds.length === 0 || ids.length === 0) return [];
      return db
        .all<PodcastRow>(
          sql`SELECT ${PODCAST_COLS(userId, deps.now())} ${PODCAST_FROM} WHERE items.id IN (${list(ids)}) AND items.library_id IN (${list(s.libraryIds)}) AND ${PODCAST_VISIBLE}`,
        )
        .map(summary);
    },

    /** Minimal scoped lookup for management routes (404 when not visible to the caller). */
    podcastRef(
      libraryIds: string[],
      id: string,
    ): { id: string; libraryId: string; addedBy: string | null } | null {
      if (libraryIds.length === 0) return null;
      const r = db.get<{ id: string; library_id: string; added_by: string | null }>(
        sql`SELECT items.id, items.library_id, (SELECT added_by FROM podcasts WHERE item_id = items.id) AS added_by FROM items WHERE items.id = ${id} AND items.library_id IN (${list(libraryIds)}) AND ${PODCAST_VISIBLE}`,
      );
      return r ? { id: r.id, libraryId: r.library_id, addedBy: r.added_by } : null;
    },

    listEpisodes(
      userId: string,
      s: PodcastScope,
      podcastId: string,
      q: EpisodeListQuery,
    ): { episodes: EpisodeSummary[]; total: number } | null {
      if (!this.podcastRef(s.libraryIds, podcastId)) return null;
      const extra = [sql`e.podcast_item_id = ${podcastId}`];
      if (q.filter === "unplayed") extra.push(sql`pr.is_finished IS NOT 1`);
      return listEpisodesWhere(userId, s, extra, q);
    },

    /** "Latest episodes": across shows, optionally only followed ones and only unfinished ones. */
    latestEpisodes(userId: string, s: PodcastScope, q: EpisodeListQuery) {
      const extra: SQL[] = [];
      if (q.followed) {
        extra.push(
          sql`EXISTS (SELECT 1 FROM podcast_follows fq WHERE fq.user_id = ${userId} AND fq.podcast_item_id = e.podcast_item_id)`,
        );
      }
      if (q.unplayed) extra.push(sql`pr.is_finished IS NOT 1`);
      return listEpisodesWhere(userId, s, extra, q);
    },

    getEpisode(userId: string, s: PodcastScope, id: string): EpisodeDetail | null {
      if (s.libraryIds.length === 0) return null;
      const r = db.get<EpisodeRow>(
        sql`SELECT ${EP_COLS} ${epFrom(userId)} WHERE e.id = ${id} AND ${episodeScope(s)}`,
      );
      return r ? episodeDetail(r, s) : null;
    },

    /** Shows and episodes ranked by bm25. `null` when the text has nothing searchable. */
    search(
      userId: string,
      s: PodcastScope,
      text: string,
      limit: number,
    ): { podcasts: PodcastSummary[]; episodes: EpisodeSummary[] } | null {
      const match = ftsQuery(text);
      if (match === null) return null;
      if (s.libraryIds.length === 0) return { podcasts: [], episodes: [] };
      const ranked = (type: "podcast" | "episode") =>
        db
          .all<{ entity_id: string }>(
            sql`SELECT entity_id FROM podcast_search WHERE podcast_search MATCH ${match} AND entity_type = ${type} AND library_id IN (${list(s.libraryIds)}) ORDER BY bm25(podcast_search) LIMIT ${limit}`,
          )
          .map((r) => r.entity_id);
      const podIds = ranked("podcast");
      const epIds = ranked("episode");
      const now = deps.now();
      const podRows =
        podIds.length === 0
          ? []
          : db.all<PodcastRow>(
              sql`SELECT ${PODCAST_COLS(userId, now)} ${PODCAST_FROM} WHERE items.id IN (${list(podIds)}) AND items.library_id IN (${list(s.libraryIds)}) AND ${PODCAST_VISIBLE}`,
            );
      const epRows =
        epIds.length === 0
          ? []
          : db.all<EpisodeRow>(
              sql`SELECT ${EP_COLS} ${epFrom(userId)} WHERE e.id IN (${list(epIds)}) AND ${episodeScope(s)}`,
            );
      const byPod = new Map(podRows.map((r) => [r.id, r]));
      const byEp = new Map(epRows.map((r) => [r.id, r]));
      return {
        podcasts: podIds.flatMap((id) => {
          const r = byPod.get(id);
          return r ? [summary(r)] : [];
        }),
        episodes: epIds.flatMap((id) => {
          const r = byEp.get(id);
          return r ? [episodeSummary(r, s)] : [];
        }),
      };
    },

    /** `GET /api/home` additions: unfinished episodes with progress, and new episodes of followed shows. */
    home(
      userId: string,
      s: PodcastScope,
      limits: { continueListening?: number; newEpisodes?: number } = {},
    ): { continueListening: EpisodeSummary[]; newEpisodes: EpisodeSummary[] } {
      if (s.libraryIds.length === 0) return { continueListening: [], newEpisodes: [] };
      const cont = db.all<EpisodeRow>(
        sql`SELECT ${EP_COLS} ${epFrom(userId)} WHERE ${episodeScope(s)} AND pr.position_ms > 0 AND pr.is_finished = 0 AND NOT EXISTS (SELECT 1 FROM home_hidden_episodes h WHERE h.user_id = ${userId} AND h.episode_id = e.id AND pr.server_updated_at <= h.hidden_at) ORDER BY pr.client_updated_at DESC LIMIT ${limits.continueListening ?? 12}`,
      );
      const fresh = db.all<EpisodeRow>(
        sql`SELECT ${EP_COLS} ${epFrom(userId)} WHERE ${episodeScope(s)} AND e.pub_date >= ${unplayedWindowStart(deps.now())} AND EXISTS (SELECT 1 FROM podcast_follows fq WHERE fq.user_id = ${userId} AND fq.podcast_item_id = e.podcast_item_id) AND (pr.target_id IS NULL OR (pr.position_ms = 0 AND pr.is_finished = 0)) AND NOT EXISTS (SELECT 1 FROM home_hidden_episodes h WHERE h.user_id = ${userId} AND h.episode_id = e.id) ORDER BY e.pub_date DESC, e.id LIMIT ${limits.newEpisodes ?? 12}`,
      );
      return {
        continueListening: cont.map((r) => episodeSummary(r, s)),
        newEpisodes: fresh.map((r) => episodeSummary(r, s)),
      };
    },

    /** An episode in an accessible podcast library, for progress writes. */
    visibleEpisode(libraryIds: string[], id: string): { id: string; libraryId: string } | null {
      if (libraryIds.length === 0) return null;
      const r = db.get<{ id: string; library_id: string }>(
        sql`SELECT e.id, p.library_id FROM episodes e JOIN items p ON p.id = e.podcast_item_id WHERE e.id = ${id} AND p.library_id IN (${list(libraryIds)}) AND ${EPISODE_VISIBLE}`,
      );
      return r ? { id: r.id, libraryId: r.library_id } : null;
    },

    /** Which of `ids` are visible episodes (scopes `GET /api/progress`). */
    visibleEpisodeIds(libraryIds: string[], ids: string[]): Set<string> {
      const out = new Set<string>();
      if (libraryIds.length === 0) return out;
      for (let i = 0; i < ids.length; i += 400) {
        const chunk = ids.slice(i, i + 400);
        for (const r of db.all<{ id: string }>(
          sql`SELECT e.id FROM episodes e JOIN items p ON p.id = e.podcast_item_id WHERE e.id IN (${list(chunk)}) AND p.library_id IN (${list(libraryIds)}) AND ${EPISODE_VISIBLE}`,
        )) {
          out.add(r.id);
        }
      }
      return out;
    },

    /** Everything playback needs about one visible episode (server-internal: includes the key). */
    playbackRow(libraryIds: string[], id: string) {
      if (libraryIds.length === 0) return null;
      const r = db.get<{
        id: string;
        podcast_item_id: string;
        library_id: string;
        title: string;
        enclosure_url: string;
        enclosure_type: string | null;
        media_kind: "audio" | "video";
        duration_ms: number | null;
        keep_video: number;
        file_id: string | null;
        key: string | null;
        size: number | null;
        etag: string | null;
        mime: string | null;
        missing_since: number | null;
        probe_status: string | null;
        yt: number;
        preserve_state: string;
        preserve_error: string | null;
      }>(
        sql`SELECT e.id, EXISTS(SELECT 1 FROM youtube_videos yv WHERE yv.episode_id = e.id) AS yt, e.preserve_state, e.preserve_error, e.podcast_item_id, p.library_id, e.title, e.enclosure_url, e.enclosure_type, e.media_kind, e.duration_ms, pc.keep_video, e.file_id, f.key, f.size, f.etag, f.mime, f.missing_since, f.probe_status FROM episodes e JOIN items p ON p.id = e.podcast_item_id JOIN podcasts pc ON pc.item_id = e.podcast_item_id LEFT JOIN files f ON f.id = e.file_id WHERE e.id = ${id} AND p.library_id IN (${list(libraryIds)}) AND ${EPISODE_VISIBLE}`,
      );
      if (!r) return null;
      const healthy =
        r.file_id !== null && r.key !== null && r.missing_since === null && r.probe_status === "ok";
      return {
        id: r.id,
        podcastId: r.podcast_item_id,
        libraryId: r.library_id,
        title: r.title,
        enclosureUrl: r.enclosure_url,
        enclosureType: r.enclosure_type,
        mediaKind: r.media_kind,
        durationMs: r.duration_ms,
        keepVideo: r.keep_video === 1,
        /** A YouTube-sourced episode: its "enclosure" is a YouTube page, never played or fetched. */
        youtube: r.yt === 1,
        preserveState: r.preserve_state,
        preserveError: r.preserve_error,
        copy: healthy
          ? {
              fileId: r.file_id as string,
              key: r.key as string,
              size: r.size ?? 0,
              etag: r.etag,
              mime: r.mime ?? "application/octet-stream",
            }
          : null,
      };
    },

    /** Cover hash of a visible podcast. */
    coverHash(libraryIds: string[], id: string): { found: boolean; hash: string | null } {
      if (libraryIds.length === 0) return { found: false, hash: null };
      const r = db.get<{ hash: string | null }>(
        sql`SELECT a.hash AS hash FROM items LEFT JOIN art a ON a.id = items.cover_art_id WHERE items.id = ${id} AND items.library_id IN (${list(libraryIds)}) AND ${PODCAST_VISIBLE}`,
      );
      return r ? { found: true, hash: r.hash } : { found: false, hash: null };
    },

    /** `itemCount` of podcast libraries. */
    podcastCounts(libraryIds: string[]): Map<string, number> {
      const out = new Map<string, number>();
      if (libraryIds.length === 0) return out;
      for (const r of db.all<{ library_id: string; n: number }>(
        sql`SELECT items.library_id, count(*) AS n FROM items WHERE items.library_id IN (${list(libraryIds)}) AND ${PODCAST_VISIBLE} GROUP BY items.library_id`,
      )) {
        out.set(r.library_id, r.n);
      }
      return out;
    },

    /** Gauges: feeds by status, episodes, queued plus running preserve work. */
    stats(): { feeds: { status: string; n: number }[]; episodes: number; preservePending: number } {
      return {
        feeds: db.all<{ status: string; n: number }>(
          sql`SELECT feed_status AS status, count(*) AS n FROM podcasts GROUP BY feed_status`,
        ),
        episodes: db.get<{ n: number }>(sql`SELECT count(*) AS n FROM episodes`)?.n ?? 0,
        preservePending:
          db.get<{ n: number }>(
            sql`SELECT count(*) AS n FROM episodes WHERE preserve_state IN ('queued', 'running')`,
          )?.n ?? 0,
      };
    },
  };
}

export type PodcastQueries = ReturnType<typeof createPodcastQueries>;
