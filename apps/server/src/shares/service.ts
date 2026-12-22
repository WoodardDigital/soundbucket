/**
 * Snippet sharing (SHARES-SPEC): the rows, the limits, the public "does this link still work" check,
 * the clip cache and its housekeeping. HTTP lives in `http/routes/shares*.ts`.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type AdminShareOut,
  SHARE_FAILURES,
  type ShareFailure,
  type ShareLimits,
  type ShareOut,
  type ShareState,
} from "@soundbucket/api";
import { and, desc, eq, gt, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { LibrariesService } from "../auth/libraries.js";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { type Share, shares, users } from "../db/schema.js";
import { HttpError } from "../http/errors.js";
import type { Logger } from "../lib/logger.js";
import type { Metrics } from "../metrics.js";
import { BuildBusyError, type BuilderDeps, clipPath, createBuilder } from "./builder.js";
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

export type PublicCheck =
  | { status: "unknown" }
  | { status: "ended" }
  | { status: "ok"; share: Share; target: ShareTarget };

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
  });
  const plays = new Map<string, number>();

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
    },

    clipFile: (share: Share) => clipPath(config.dir, share.id),

    state(share: Share): { state: ShareState; failure: ShareFailure | null } {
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

    toAdminOut(share: Share & { username: string }, base: string): AdminShareOut {
      return { ...api.toOut(share, base), userId: share.userId, username: share.username };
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
      if (!deps.libraries.hasRole(share.userId, share.libraryId, "listener")) {
        return { status: "ended" };
      }
      const target = targets.resolve(share.kind, share.targetId, [share.libraryId]);
      if (!target) return { status: "ended" };
      return { status: "ok", share, target };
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
      const live = new Set(
        db
          .select({ id: shares.id })
          .from(shares)
          .where(and(isNull(shares.revokedAt), gt(shares.expiresAt, t)))
          .all()
          .map((r) => r.id),
      );
      let files = 0;
      for (const name of await readdir(config.dir).catch(() => [] as string[])) {
        const path = join(config.dir, name);
        const clip = /^([0-9a-f-]{36})\.m4a$/.exec(name);
        let drop = false;
        if (clip) drop = !live.has(clip[1] as string);
        else if (name.endsWith(".tmp")) {
          const s = await stat(path).catch(() => null);
          drop = s !== null && t - s.mtimeMs > STALE_TMP_MS;
        }
        if (drop) {
          await rm(path, { force: true });
          files++;
        }
      }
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
