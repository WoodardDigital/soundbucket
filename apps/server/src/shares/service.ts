/**
 * Snippet sharing (SHARES-SPEC): the rows, the limits, the public "does this link still work" check,
 * the clip cache and its housekeeping. HTTP lives in `http/routes/shares*.ts`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import {
  type AdminShareOut,
  SHARE_CACHE_LINK_LIMIT,
  SHARE_FAILURES,
  type ShareCacheClearResponse,
  type ShareCacheLink,
  type ShareCacheSummary,
  type ShareFailure,
  type ShareLimits,
  type ShareOut,
  type ShareState,
} from "@soundbucket/api";
import { and, asc, desc, eq, gt, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { LibrariesService } from "../auth/libraries.js";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { type Share, type ShareTrack, shares, shareTracks, users } from "../db/schema.js";
import { HttpError } from "../http/errors.js";
import type { Logger } from "../lib/logger.js";
import type { Metrics } from "../metrics.js";
import {
  BuildBusyError,
  type BuilderDeps,
  clipPath,
  createBuilder,
  TrackBusyError,
  trackClipPath,
  trackJobKey,
} from "./builder.js";
import { buildClip, type ClipTools } from "./clip.js";
import { MIN_CLIP_MS } from "./range.js";
import { createTargets, type ShareTarget } from "./targets.js";

const DAY = 86_400_000;
const PLAY_DEDUPE_MS = 10 * 60_000;
/** Rows linger this long after the link ended, then go. */
const ROW_RETENTION_MS = 30 * DAY;
const FAILED_RETENTION_MS = DAY;
const STALE_TMP_MS = 3_600_000;

/** 22 base64url characters: 128 random bits. Checked before any database lookup. */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const FAILURES: ReadonlySet<string> = new Set(SHARE_FAILURES);
/** `<shareId>.m4a`, or `<shareId>.<idx>.m4a` for a song of a playlist link. */
const CLIP_FILE = /^([0-9a-f-]{36})(?:\.(\d{1,4}))?\.m4a$/;
/** A clip used (written or served) this recently is never evicted. */
const EVICT_GRACE_MS = 5 * 60_000;

export interface SharesDeps {
  db: Db;
  config: Config["shares"];
  tmpDir: string;
  now: () => number;
  logger: Pick<Logger, "warn" | "error" | "info">;
  metrics: Pick<Metrics, "sharesCreated" | "sharePlays" | "shareClipBuilds">;
  libraries: Pick<LibrariesService, "hasRole">;
  music: BuilderDeps["music"];
  items: BuilderDeps["items"];
  podcasts?: BuilderDeps["podcasts"];
  storeFor: BuilderDeps["storeFor"];
  tools: { ffmpegPath: string; ffprobePath: string; timeoutMs?: number };
  version: string;
  /** Test seams. */
  /** How long a create or a public clip request waits for a build (default 20 s). */
  waitMs?: number;
  build?: BuilderDeps["build"];
  headroomBytes?: number;
}

/** One song of a playlist link as it stands now: the snapshot row plus whether it can still be played. */
export type PublicTrack = ShareTrack & { available: boolean; coverHash: string | null };

export type PublicCheck =
  | { status: "unknown" }
  | { status: "ended" }
  | { status: "ok"; share: Share; target: ShareTarget }
  /** A playlist link that works: at least one song is still available. */
  | { status: "playlist"; share: Share; tracks: PublicTrack[] };

/** A song of a playlist share to put in the snapshot. */
export interface PlaylistShareTrack {
  trackId: string;
  libraryId: string;
  title: string;
  subtitle: string | null;
  durationMs: number;
}

export function createShares(deps: SharesDeps) {
  const { db, config, now } = deps;
  const targets = createTargets(db);
  const clipTools: ClipTools & { ffprobePath: string } = {
    ffmpegPath: deps.tools.ffmpegPath,
    ffprobePath: deps.tools.ffprobePath,
    timeoutMs: deps.tools.timeoutMs ?? 120_000,
    userAgent: `SoundBucket/${deps.version}`,
  };
  const builder = createBuilder({
    db,
    dir: config.dir,
    tmpDir: deps.tmpDir,
    now,
    logger: deps.logger,
    metrics: deps.metrics,
    tools: clipTools,
    probeTtlSec: 900,
    music: deps.music,
    items: deps.items,
    podcasts: deps.podcasts,
    storeFor: deps.storeFor,
    build: deps.build ?? buildClip,
    headroomBytes: deps.headroomBytes,
    makeRoom: (bytes) => makeRoom(bytes),
  });
  const plays = new Map<string, number>();

  /**
   * The clip cache budget (SB_SHARE_CACHE_MAX_MB). Recency is the file's atime, which `touch` sets
   * explicitly on every serve (so it does not depend on mount options) and leaves mtime alone (the
   * ETag uses it). A file used (served or written) in the last EVICT_GRACE_MS is never evicted, so a
   * just-built clip is there for the request that waits for it, and a clip being served is safe.
   *
   * The idle rule (SB_SHARE_CACHE_IDLE_DAYS) uses the same recency: a clip nobody has played for that
   * many days is deleted whatever the budget, and is cut again if someone plays it.
   */
  const budgetBytes = () => config.cacheMaxMb * 1024 * 1024;
  async function evict(needBytes: number): Promise<number> {
    const files: { path: string; size: number; used: number; evictable: boolean }[] = [];
    let total = 0;
    const t = Date.now();
    for (const name of await readdir(config.dir).catch(() => [] as string[])) {
      const clip = CLIP_FILE.test(name);
      if (!clip && !name.endsWith(".tmp")) continue;
      const path = join(config.dir, name);
      const s = await stat(path).catch(() => null);
      if (!s) continue;
      total += s.size;
      const used = Math.max(s.atimeMs, s.mtimeMs);
      files.push({ path, size: s.size, used, evictable: clip && t - used > EVICT_GRACE_MS });
    }
    let removed = 0;
    const idleMs = config.cacheIdleDays * 86_400_000;
    for (const f of files.sort((a, b) => a.used - b.used)) {
      const idle = idleMs > 0 && t - f.used > idleMs;
      if (!idle && total + needBytes <= budgetBytes()) break;
      if (!f.evictable) continue;
      await rm(f.path, { force: true });
      total -= f.size;
      removed++;
    }
    return removed;
  }
  /** The finished clip files in the cache folder (temporary files of builds in progress are left out). */
  async function cacheFiles(): Promise<
    { path: string; shareId: string; idx: number | null; size: number; used: number }[]
  > {
    const out: Awaited<ReturnType<typeof cacheFiles>> = [];
    for (const name of await readdir(config.dir).catch(() => [] as string[])) {
      const m = CLIP_FILE.exec(name);
      if (!m) continue;
      const path = join(config.dir, name);
      const s = await stat(path).catch(() => null);
      if (!s?.isFile()) continue;
      out.push({
        path,
        shareId: m[1] as string,
        idx: m[2] === undefined ? null : Number(m[2]),
        size: s.size,
        used: Math.max(s.atimeMs, s.mtimeMs),
      });
    }
    return out;
  }
  let evicting: Promise<unknown> = Promise.resolve();
  /** Make room for a clip of about `bytes`, one eviction pass at a time. */
  function makeRoom(bytes: number): Promise<void> {
    const run = evicting.then(() => evict(bytes)).catch(() => 0);
    evicting = run;
    return run.then(() => undefined);
  }

  const activeWhere = (t: number) =>
    and(
      isNull(shares.revokedAt),
      gt(shares.expiresAt, t),
      // built at least once, or still being built for the first time (a failed first build is not a link)
      or(isNotNull(shares.builtAt), isNull(shares.buildError)),
    );

  const api = {
    config,
    tmpDir: deps.tmpDir,
    targets,
    builder,
    /** How long a create or a public clip request waits for a build. */
    waitMs: deps.waitMs ?? 20_000,

    get enabled(): boolean {
      return config.enabled;
    },

    limits(): ShareLimits {
      return {
        enabled: config.enabled,
        minMs: MIN_CLIP_MS,
        maxMusicMs: config.maxMusicSeconds * 1000,
        maxSpokenMs: config.maxSpokenSeconds * 1000,
        ttlDays: config.ttlDays,
        maxActive: config.maxActivePerUser,
        maxPlaylistTracks: config.maxPlaylistTracks,
      };
    },

    caps: () => ({
      maxMusicMs: config.maxMusicSeconds * 1000,
      maxSpokenMs: config.maxSpokenSeconds * 1000,
    }),

    byId(id: string): Share | null {
      return db.select().from(shares).where(eq(shares.id, id)).get() ?? null;
    },

    byToken(token: string): Share | null {
      if (!TOKEN_PATTERN.test(token)) return null;
      return db.select().from(shares).where(eq(shares.token, token)).get() ?? null;
    },

    activeCount(userId: string): number {
      return (
        db
          .select({ n: sql<number>`count(*)` })
          .from(shares)
          .where(and(eq(shares.userId, userId), activeWhere(now())))
          .get()?.n ?? 0
      );
    },

    /** The member's active links, newest first. */
    listActive(userId: string): Share[] {
      return db
        .select()
        .from(shares)
        .where(and(eq(shares.userId, userId), activeWhere(now())))
        .orderBy(desc(shares.createdAt), desc(shares.id))
        .all();
    },

    /** Everyone's active links, newest first; `cursor` is `<createdAt>.<id>` of the last row seen. */
    listAdmin(o: { userId?: string; cursor?: string; limit: number }): {
      rows: (Share & { username: string })[];
      nextCursor: string | null;
    } {
      let after = sql`1 = 1`;
      if (o.cursor) {
        const m = /^(\d{1,16})\.([A-Za-z0-9-]{1,64})$/.exec(o.cursor);
        if (!m) throw new HttpError(400, "invalid_request", "cursor: not a valid cursor");
        after = sql`(${shares.createdAt} < ${Number(m[1])} OR (${shares.createdAt} = ${Number(m[1])} AND ${shares.id} < ${m[2]}))`;
      }
      const rows = db
        .select({ share: shares, username: users.username })
        .from(shares)
        .innerJoin(users, eq(users.id, shares.userId))
        .where(and(activeWhere(now()), o.userId ? eq(shares.userId, o.userId) : undefined, after))
        .orderBy(desc(shares.createdAt), desc(shares.id))
        .limit(o.limit + 1)
        .all();
      const page = rows.slice(0, o.limit);
      const last = page[page.length - 1]?.share;
      return {
        rows: page.map((r) => ({ ...r.share, username: r.username })),
        nextCursor: rows.length > o.limit && last ? `${last.createdAt}.${last.id}` : null,
      };
    },

    /** Insert the row (the caller has checked the target, the range and the rate limit). */
    create(o: { userId: string; target: ShareTarget; startMs: number; endMs: number }): Share {
      if (api.activeCount(o.userId) >= config.maxActivePerUser) {
        throw new HttpError(
          409,
          "too_many_shares",
          `you already have ${config.maxActivePerUser} active share links; revoke one first`,
        );
      }
      const t = now();
      const row: Share = {
        id: randomUUID(),
        token: randomBytes(16).toString("base64url"),
        userId: o.userId,
        libraryId: o.target.libraryId,
        targetType: o.target.type,
        targetId: o.target.id,
        kind: o.target.kind,
        startMs: o.startMs,
        endMs: o.endMs,
        title: o.target.title,
        subtitle: o.target.subtitle,
        createdAt: t,
        expiresAt: t + config.ttlDays * DAY,
        revokedAt: null,
        playCount: 0,
        lastPlayedAt: null,
        builtAt: null,
        buildError: null,
      };
      db.insert(shares).values(row).run();
      deps.metrics.sharesCreated.inc();
      return row;
    },

    /**
     * Insert a playlist link and its snapshot (the caller has resolved the playlist and the rate limit).
     * Each song's clip is `0..min(duration, music cap)`; nothing is cut until it is first played.
     */
    createPlaylist(o: {
      userId: string;
      playlistId: string;
      name: string;
      tracks: PlaylistShareTrack[];
    }): Share {
      if (api.activeCount(o.userId) >= config.maxActivePerUser) {
        throw new HttpError(
          409,
          "too_many_shares",
          `you already have ${config.maxActivePerUser} active share links; revoke one first`,
        );
      }
      const t = now();
      const capMs = config.maxMusicSeconds * 1000;
      const snapshot = o.tracks.map((tr, idx) => ({
        shareId: "",
        idx,
        trackId: tr.trackId,
        libraryId: tr.libraryId,
        title: tr.title.slice(0, 300),
        subtitle: tr.subtitle === null ? null : tr.subtitle.slice(0, 300),
        durationMs: tr.durationMs,
        endMs: Math.min(tr.durationMs, capMs),
        builtAt: null,
      }));
      const n = snapshot.length;
      const row: Share = {
        id: randomUUID(),
        token: randomBytes(16).toString("base64url"),
        userId: o.userId,
        libraryId: null,
        targetType: "playlist",
        targetId: o.playlistId,
        kind: "playlist",
        startMs: 0,
        endMs: snapshot.reduce((sum, r) => sum + r.endMs, 0),
        title: o.name.slice(0, 300),
        subtitle: `${n} ${n === 1 ? "song" : "songs"}`,
        createdAt: t,
        expiresAt: t + config.ttlDays * DAY,
        revokedAt: null,
        playCount: 0,
        lastPlayedAt: null,
        builtAt: null,
        buildError: null,
      };
      db.transaction((tx) => {
        tx.insert(shares).values(row).run();
        for (let i = 0; i < snapshot.length; i += 100) {
          tx.insert(shareTracks)
            .values(snapshot.slice(i, i + 100).map((r) => ({ ...r, shareId: row.id })))
            .run();
        }
      });
      deps.metrics.sharesCreated.inc();
      return row;
    },

    /** A playlist link's songs in order. */
    tracksOf(shareId: string): ShareTrack[] {
      return db
        .select()
        .from(shareTracks)
        .where(eq(shareTracks.shareId, shareId))
        .orderBy(asc(shareTracks.idx))
        .all();
    },

    trackCount(shareId: string): number {
      return (
        db
          .select({ n: sql<number>`count(*)` })
          .from(shareTracks)
          .where(eq(shareTracks.shareId, shareId))
          .get()?.n ?? 0
      );
    },

    /** Drop a row that never got going (the queue was full). */
    discard(id: string): void {
      db.delete(shares).where(eq(shares.id, id)).run();
    },

    async revoke(share: Share): Promise<void> {
      db.update(shares)
        .set({ revokedAt: now() })
        .where(and(eq(shares.id, share.id), isNull(shares.revokedAt)))
        .run();
      await rm(clipPath(config.dir, share.id), { force: true });
      if (share.kind === "playlist") {
        for (const st of api.tracksOf(share.id)) {
          await rm(trackClipPath(config.dir, share.id, st.idx), { force: true });
        }
      }
    },

    clipFile: (share: Share) => clipPath(config.dir, share.id),

    /** The cached clip of song `idx` of a playlist link. */
    trackClipFile: (share: Share, idx: number) => trackClipPath(config.dir, share.id, idx),

    /** The queue key of a playlist song's build (for `builder.building` and `recentlyFailed`). */
    trackJobKey,

    state(share: Share): { state: ShareState; failure: ShareFailure | null } {
      // A playlist link is ready at once: its songs are cut when first played.
      if (share.kind === "playlist") return { state: "ready", failure: null };
      if (existsSync(clipPath(config.dir, share.id))) return { state: "ready", failure: null };
      if (builder.building(share.id)) return { state: "preparing", failure: null };
      if (share.buildError && share.builtAt === null) {
        return {
          state: "failed",
          failure: FAILURES.has(share.buildError)
            ? (share.buildError as ShareFailure)
            : "build_failed",
        };
      }
      return { state: "preparing", failure: null };
    },

    /** `base` is the origin the link is built on (no trailing slash). */
    toOut(share: Share, base: string): ShareOut {
      const { state, failure } = api.state(share);
      const path = `/s/${share.token}`;
      return {
        id: share.id,
        kind: share.kind,
        targetId: share.targetId,
        title: share.title,
        subtitle: share.subtitle,
        startMs: share.startMs,
        endMs: share.endMs,
        trackCount: share.kind === "playlist" ? api.trackCount(share.id) : null,
        createdAt: share.createdAt,
        expiresAt: share.expiresAt,
        state,
        failure,
        url: `${base}${path}`,
        path,
        playCount: share.playCount,
        lastPlayedAt: share.lastPlayedAt,
      };
    },

    toAdminOut(share: Share & { username: string }, base: string, cacheBytes = 0): AdminShareOut {
      return {
        ...api.toOut(share, base),
        userId: share.userId,
        username: share.username,
        cacheBytes,
      };
    },

    /** Bytes of cached audio per share id (links with no files are not in the map). */
    async cacheBytesByShare(): Promise<Map<string, number>> {
      const bytes = new Map<string, number>();
      for (const f of await cacheFiles())
        bytes.set(f.shareId, (bytes.get(f.shareId) ?? 0) + f.size);
      return bytes;
    },

    /** What is in the clip cache, per link, largest first (at most SHARE_CACHE_LINK_LIMIT links). */
    async cacheReport(): Promise<ShareCacheSummary> {
      const groups = new Map<string, { bytes: number; fileCount: number; lastUsedAt: number }>();
      let totalBytes = 0;
      let fileCount = 0;
      for (const f of await cacheFiles()) {
        totalBytes += f.size;
        fileCount++;
        const g = groups.get(f.shareId) ?? { bytes: 0, fileCount: 0, lastUsedAt: 0 };
        g.bytes += f.size;
        g.fileCount++;
        g.lastUsedAt = Math.max(g.lastUsedAt, Math.round(f.used));
        groups.set(f.shareId, g);
      }
      const sorted = [...groups.entries()].sort(
        (a, b) => b[1].bytes - a[1].bytes || a[0].localeCompare(b[0]),
      );
      const t = now();
      const links: ShareCacheLink[] = sorted.slice(0, SHARE_CACHE_LINK_LIMIT).map(([id, g]) => {
        const r = db
          .select({ share: shares, username: users.username })
          .from(shares)
          .leftJoin(users, eq(users.id, shares.userId))
          .where(eq(shares.id, id))
          .get();
        return {
          shareId: id,
          ...g,
          title: r?.share.title ?? null,
          kind: r?.share.kind ?? null,
          userId: r?.share.userId ?? null,
          username: r?.username ?? null,
          active: r !== undefined && r.share.revokedAt === null && r.share.expiresAt > t,
        } as ShareCacheLink;
      });
      return {
        totalBytes,
        fileCount,
        budgetBytes: budgetBytes(),
        idleDays: config.cacheIdleDays,
        links,
        linkCount: sorted.length,
        truncated: sorted.length > links.length,
      };
    },

    /**
     * Delete the cached audio of one link, or of all. Links are not changed: a missing file is cut
     * again when the link is played. A file used in the last EVICT_GRACE_MS (it may be streaming) or
     * being built right now is left alone and counted in `skipped`. Null: `shareId` is unknown (no
     * row and no files).
     */
    async clearCache(shareId?: string): Promise<ShareCacheClearResponse | null> {
      let list = await cacheFiles();
      if (shareId !== undefined) {
        list = list.filter((f) => f.shareId === shareId);
        if (list.length === 0 && !api.byId(shareId)) return null;
      }
      let files = 0;
      let bytes = 0;
      let skipped = 0;
      const t = Date.now();
      for (const f of list) {
        const key = f.idx === null ? f.shareId : trackJobKey(f.shareId, f.idx);
        // Checked again right before the delete: a build may have started while we walked the folder.
        if (t - f.used <= EVICT_GRACE_MS || builder.building(key)) {
          skipped++;
          continue;
        }
        await rm(f.path, { force: true });
        files++;
        bytes += f.size;
      }
      return { files, bytes, skipped };
    },

    /** The `503 share_busy` error, counted as a build result `busy`. */
    refuseBusy(): HttpError {
      deps.metrics.shareClipBuilds.inc({ result: "busy" });
      return busy();
    },

    /** Start (or join) the build of a share's clip. Throws `HttpError` 503 `share_busy` when full. */
    ensure(share: Share): Promise<void> {
      try {
        return builder.ensure(share);
      } catch (err) {
        if (err instanceof BuildBusyError) throw api.refuseBusy();
        throw err;
      }
    },

    /** Start (or join) the build of one song of a playlist link. Throws 503 `share_busy` when full. */
    ensureTrack(share: Share, st: ShareTrack): Promise<void> {
      try {
        return builder.ensureTrack(share, st);
      } catch (err) {
        if (err instanceof BuildBusyError) throw api.refuseBusy();
        // Too many songs of playlist links are being cut: this visitor retries, members are not starved.
        if (err instanceof TrackBusyError) {
          throw new HttpError(
            503,
            "share_preparing",
            "the clip is being prepared; try again in a moment",
            { "retry-after": "5" },
          );
        }
        throw err;
      }
    },

    /** Mark a clip file as just used (its atime; mtime is kept). Called on every serve. */
    async touch(path: string, mtimeMs: number): Promise<void> {
      await utimes(path, Date.now() / 1000, mtimeMs / 1000).catch(() => undefined);
    },

    /** Evict least recently used clips until the folder fits the budget (hourly, and before a build). */
    evict: () => evict(0),

    /** Wait for a build up to `ms`; true when it finished in time. */
    async waitFor(promise: Promise<void>, ms: number): Promise<boolean> {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<false>((r) => {
        timer = setTimeout(() => r(false), ms);
        timer.unref?.();
      });
      try {
        return await Promise.race([promise.then(() => true as const), timeout]);
      } finally {
        clearTimeout(timer);
      }
    },

    /**
     * Does this public link work (SHARES-SPEC 5)? Sharing on, row there, not revoked or expired, the
     * sharer active and still a listener on the library, the target still there. Unknown and ended
     * links are told apart only by status code.
     */
    resolvePublic(token: string): PublicCheck {
      if (!config.enabled) return { status: TOKEN_PATTERN.test(token) ? "ended" : "unknown" };
      const share = api.byToken(token);
      if (!share) return { status: "unknown" };
      if (share.revokedAt !== null || share.expiresAt <= now()) return { status: "ended" };
      if (share.kind === "playlist") {
        // Playlist sharing switched off, or no song is left that the sharer can still reach.
        if (config.maxPlaylistTracks === 0) return { status: "ended" };
        const tracks = api.publicTracks(share);
        if (!tracks.some((t) => t.available)) return { status: "ended" };
        return { status: "playlist", share, tracks };
      }
      if (share.libraryId === null) return { status: "ended" };
      if (!deps.libraries.hasRole(share.userId, share.libraryId, "listener")) {
        return { status: "ended" };
      }
      const target = targets.resolve(share.kind, share.targetId, [share.libraryId]);
      if (!target) return { status: "ended" };
      return { status: "ok", share, target };
    },

    /**
     * One song of a playlist link, for the audio route (the browser sends many Range requests per
     * song): only that song is looked up, not the whole list. Anything but a playable song takes the
     * full path, so ended links and missing songs answer exactly as `resolvePublic` does.
     */
    resolvePublicTrack(
      token: string,
      idx: number,
    ): PublicCheck | { status: "track"; share: Share; track: PublicTrack } {
      const share = config.enabled ? api.byToken(token) : undefined;
      if (
        share?.kind === "playlist" &&
        share.revokedAt === null &&
        share.expiresAt > now() &&
        config.maxPlaylistTracks > 0
      ) {
        const row = db
          .select()
          .from(shareTracks)
          .where(and(eq(shareTracks.shareId, share.id), eq(shareTracks.idx, idx)))
          .get();
        const track = row ? api.publicTracks(share, [row])[0] : undefined;
        if (track?.available) return { status: "track", share, track };
      }
      return api.resolvePublic(token);
    },

    /**
     * The songs of a playlist link with whether each still plays: the track is there and visible, in the
     * library it was shared from, and the sharer is still an enabled listener of that library.
     */
    publicTracks(share: Share, rows: ShareTrack[] = api.tracksOf(share.id)): PublicTrack[] {
      const live = targets.liveTracks(rows.map((r) => r.trackId));
      const access = new Map<string, boolean>();
      const can = (libraryId: string) => {
        let ok = access.get(libraryId);
        if (ok === undefined) {
          ok = deps.libraries.hasRole(share.userId, libraryId, "listener");
          access.set(libraryId, ok);
        }
        return ok;
      };
      return rows.map((r) => {
        const l = live.get(r.trackId);
        const available = l !== undefined && l.libraryId === r.libraryId && can(r.libraryId);
        return { ...r, available, coverHash: available ? l.coverHash : null };
      });
    },

    /** True when this request should count as a play: once per token and address per 10 minutes. */
    countPlay(share: Share, ip: string): boolean {
      const t = now();
      const key = `${share.token}|${ip}`;
      const last = plays.get(key);
      if (last !== undefined && t - last < PLAY_DEDUPE_MS) return false;
      plays.set(key, t);
      if (plays.size > 10_000) {
        for (const [k, at] of plays) if (t - at >= PLAY_DEDUPE_MS) plays.delete(k);
        if (plays.size > 10_000) plays.clear();
      }
      db.update(shares)
        .set({ playCount: sql`${shares.playCount} + 1`, lastPlayedAt: t })
        .where(eq(shares.id, share.id))
        .run();
      deps.metrics.sharePlays.inc();
      return true;
    },

    /**
     * Hourly: clip files of ended links, files with no row, leftover temporary files; rows 30 days after
     * the link ended, failed rows after a day.
     */
    async purge(): Promise<{ rows: number; files: number }> {
      const t = now();
      const rows = db
        .delete(shares)
        .where(
          or(
            and(isNotNull(shares.revokedAt), lt(shares.revokedAt, t - ROW_RETENTION_MS)),
            lt(shares.expiresAt, t - ROW_RETENTION_MS),
            and(
              isNotNull(shares.buildError),
              isNull(shares.builtAt),
              lt(shares.createdAt, t - FAILED_RETENTION_MS),
            ),
          ),
        )
        .run().changes;
      const liveRows = db
        .select()
        .from(shares)
        .where(and(isNull(shares.revokedAt), gt(shares.expiresAt, t)))
        .all();
      const live = new Set(liveRows.map((r) => r.id));
      const playlists = new Map(
        liveRows.filter((r) => r.kind === "playlist").map((r) => [r.id, r]),
      );
      // Per live playlist link, which song files are still wanted (computed once, only if a file needs it).
      const wanted = new Map<string, boolean[]>();
      const songWanted = (id: string, idx: number): boolean => {
        if (config.maxPlaylistTracks === 0) return false;
        let w = wanted.get(id);
        if (!w) {
          w = api.publicTracks(playlists.get(id) as Share).map((x) => x.available);
          wanted.set(id, w);
        }
        return w[idx] === true;
      };
      let files = 0;
      for (const name of await readdir(config.dir).catch(() => [] as string[])) {
        const path = join(config.dir, name);
        const clip = CLIP_FILE.exec(name);
        let drop = false;
        if (clip) {
          const id = clip[1] as string;
          drop = !live.has(id);
          // a song that is no longer available, or every song when playlist sharing is off
          if (!drop && clip[2] !== undefined && playlists.has(id)) {
            drop = !songWanted(id, Number(clip[2]));
          }
        } else if (name.endsWith(".tmp")) {
          const s = await stat(path).catch(() => null);
          drop = s !== null && t - s.mtimeMs > STALE_TMP_MS;
        }
        if (drop) {
          await rm(path, { force: true });
          files++;
        }
      }
      files += await evict(0);
      return { rows, files };
    },

    /** Resolves when no clip is being built (tests and shutdown). */
    idle: () => builder.queue.idle(),
  };
  return api;
}

const busy = () =>
  new HttpError(
    503,
    "share_busy",
    "too many clips are being prepared right now; try again in a moment",
    { "retry-after": "5" },
  );

export { busy as shareBusy };
export type SharesApi = ReturnType<typeof createShares>;
