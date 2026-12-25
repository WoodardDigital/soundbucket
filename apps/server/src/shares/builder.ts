/**
 * Producing the clip file of a share: pick the source, cut it, record the outcome. At most two builds
 * run at once and twenty wait; a second request for the same share awaits the running build.
 */
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { ShareFailure } from "@soundbucket/api";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { type Share, shares } from "../db/schema.js";
import type { ItemsService } from "../items/service.js";
import type { Logger } from "../lib/logger.js";
import type { Metrics } from "../metrics.js";
import type { MusicService } from "../music/service.js";
import { DEFAULT_DOWNLOAD_LIMITS, MB } from "../podcasts/env.js";
import { pinDemuxer, probeLocal } from "../podcasts/extract.js";
import type { PodcastsApi } from "../podcasts/index.js";
import { FetchError } from "../podcasts/safe-fetch.js";
import { drivePodcastStoreFor } from "../podcasts/store.js";
import {
  type BuildFn,
  type ClipSource,
  type ClipStore,
  type ClipTools,
  estimateClipBytes,
} from "./clip.js";
import { planBookRange } from "./range.js";

export class BuildBusyError extends Error {
  constructor() {
    super("too many clips are being prepared");
    this.name = "BuildBusyError";
  }
}

/**
 * At most `max` jobs run, at most `maxWaiting` wait; one job per id (a second caller shares it).
 * A "heavy" job (an enclosure download) runs alone among the heavy ones, so with two slots one is
 * always free for a clip cut from a stored source.
 */
export class ClipQueue {
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly waiting: { heavy: boolean; go: () => void }[] = [];
  private active = 0;
  private activeHeavy = 0;

  constructor(
    private readonly max = 2,
    private readonly maxWaiting = 20,
    private readonly maxHeavy = 1,
  ) {}

  has(id: string): boolean {
    return this.jobs.has(id);
  }

  /** Would `run(id)` be accepted right now? */
  accepts(id: string): boolean {
    return this.jobs.has(id) || this.active < this.max || this.waiting.length < this.maxWaiting;
  }

  get size(): number {
    return this.jobs.size;
  }

  private pump(): void {
    for (let i = 0; i < this.waiting.length && this.active < this.max; ) {
      const w = this.waiting[i] as { heavy: boolean; go: () => void };
      if (w.heavy && this.activeHeavy >= this.maxHeavy) {
        i++;
        continue;
      }
      this.waiting.splice(i, 1);
      this.active++;
      if (w.heavy) this.activeHeavy++;
      w.go();
    }
  }

  /** `fn` must not throw. Throws `BuildBusyError` when the queue is full. */
  run(id: string, fn: () => Promise<void>, heavy = false): Promise<void> {
    const existing = this.jobs.get(id);
    if (existing) return existing;
    if (!this.accepts(id)) throw new BuildBusyError();
    const p = (async () => {
      await new Promise<void>((go) => {
        this.waiting.push({ heavy, go });
        this.pump();
      });
      try {
        await fn();
      } finally {
        this.active--;
        if (heavy) this.activeHeavy--;
        this.pump();
      }
    })().finally(() => this.jobs.delete(id));
    this.jobs.set(id, p);
    return p;
  }

  /** Resolves when nothing runs or waits (tests and shutdown). */
  async idle(): Promise<void> {
    while (this.jobs.size > 0) await Promise.all([...this.jobs.values()]);
  }
}

export interface BuilderDeps {
  db: Db;
  /** The clip cache directory. */
  dir: string;
  tmpDir: string;
  now: () => number;
  logger: Pick<Logger, "warn" | "error">;
  metrics: Pick<Metrics, "shareClipBuilds">;
  tools: ClipTools & { ffprobePath: string };
  probeTtlSec: number;
  music: Pick<MusicService, "trackFile">;
  items: Pick<ItemsService, "streamFiles">;
  podcasts?: Pick<PodcastsApi, "queries" | "cache" | "fetch" | "env">;
  storeFor(libraryId: string): ClipStore & { assertPlayable?(): void };
  /** Test seam; the real `buildClip` by default. */
  build: BuildFn;
  /** Test seam: shorter limits for the enclosure download. */
  headroomBytes?: number;
}

export const clipPath = (dir: string, shareId: string) => join(dir, `${shareId}.m4a`);

/** Why a source could not be set up (the clip is not even attempted). */
type SourceFailure = { failure: ShareFailure };
type Prepared = {
  source: ClipSource;
  startMs: number;
  endMs: number;
  cleanup?: () => Promise<void>;
};

const ENCLOSURE_DOWNLOAD_MS = 8 * 60_000;

export function createBuilder(d: BuilderDeps) {
  const queue = new ClipQueue();

  async function downloadEnclosure(
    p: NonNullable<BuilderDeps["podcasts"]>,
    url: string,
  ): Promise<Prepared | SourceFailure> {
    const work = join(d.tmpDir, "shares");
    await mkdir(work, { recursive: true });
    // Private, empty work directory for this job: ffmpeg never sees other downloads.
    const dir = await mkdtemp(join(work, "job-"));
    const cleanup = () => rm(dir, { recursive: true, force: true });
    try {
      const maxBytes = p.env.cfg.maxEpisodeMb * MB;
      const fs = await statfs(work).catch(() => null);
      const need = Math.min(maxBytes, 64 * MB) + (d.headroomBytes ?? 1024 * MB);
      if (fs && fs.bavail * fs.bsize < need) {
        await cleanup();
        return { failure: "build_failed" };
      }
      const limits = { ...DEFAULT_DOWNLOAD_LIMITS, ...p.env.downloadLimits };
      const part = join(dir, `${randomUUID()}.part`);
      try {
        const res = await p.fetch({
          url,
          purpose: "extract",
          maxBytes,
          decode: false,
          totalTimeoutMs: Math.min(limits.totalTimeoutMs, ENCLOSURE_DOWNLOAD_MS),
          minBytesPerSec: limits.minBytesPerSec,
          throughputWindowMs: limits.throughputWindowMs,
        });
        if (res.status !== 200) {
          res.destroy();
          await cleanup();
          return { failure: "source_unavailable" };
        }
        await pipeline(res.body, createWriteStream(part));
      } catch (err) {
        await cleanup();
        return {
          failure:
            err instanceof FetchError && err.code === "too_large"
              ? "too_large"
              : "source_unavailable",
        };
      }
      const probe = await probeLocal(part, d.tools, "audio");
      if (!probe?.hasAudio || !probe.demuxer) {
        await cleanup();
        return { failure: "unsupported_audio" };
      }
      return {
        source: { kind: "file", path: part, demuxer: probe.demuxer },
        startMs: 0,
        endMs: 0,
        cleanup,
      };
    } catch (err) {
      await cleanup();
      d.logger.warn({ err: err instanceof Error ? err.message : String(err) }, "share download");
      return { failure: "build_failed" };
    }
  }

  /** The file (or store object) a share reads from and the range inside it. */
  async function prepare(share: Share): Promise<Prepared | SourceFailure> {
    const libs = [share.libraryId];
    const store = () => {
      const s = d.storeFor(share.libraryId);
      s.assertPlayable?.();
      return s;
    };
    try {
      if (share.targetType === "track") {
        const t = d.music.trackFile(libs, share.targetId);
        if (!t) return { failure: "source_unavailable" };
        return {
          source: { kind: "store", store: store(), key: t.key, ttlSec: d.probeTtlSec },
          startMs: share.startMs,
          endMs: share.endMs,
        };
      }
      if (share.targetType === "book") {
        const item = d.items.streamFiles(libs, share.targetId);
        if (!item) return { failure: "source_unavailable" };
        const plan = planBookRange(
          item.files,
          Number.POSITIVE_INFINITY,
          share.startMs,
          share.endMs,
        );
        if (!plan) return { failure: "source_unavailable" };
        return {
          source: { kind: "store", store: store(), key: plan.file.key, ttlSec: d.probeTtlSec },
          startMs: plan.relStartMs,
          endMs: plan.relEndMs,
        };
      }
      const p = d.podcasts;
      if (!p) return { failure: "source_unavailable" };
      const row = p.queries.playbackRow(libs, share.targetId);
      if (!row) return { failure: "source_unavailable" };
      // A copy in a Drive podcast library is skipped while the owner's connection is unusable.
      const drive = row.copy ? drivePodcastStoreFor(p.env, row.libraryId) : null;
      const copy = drive && !drive.canStream() ? null : row.copy;
      const range = { startMs: share.startMs, endMs: share.endMs };
      if (copy) {
        // A kept video (`.mp4`, `.m4v`): pin the mov/mp4 demuxer; `-map 0:a:0 -vn` takes the sound.
        const video = copy.mime.startsWith("video/mp4") || /\.(mp4|m4v)$/i.test(copy.key);
        return {
          source: {
            kind: "store",
            store: store(),
            key: copy.key,
            ttlSec: d.probeTtlSec,
            ...(video ? { extHint: ".m4a" } : {}),
          },
          ...range,
        };
      }
      // A YouTube episode's "enclosure" is a page, never fetched: it needs its copy first.
      if (row.youtube) return { failure: "source_unavailable" };
      if (!p.env.cfg.enabled) return { failure: "source_unavailable" };
      const cached = await p.cache.state({ id: row.id, enclosureUrl: row.enclosureUrl });
      if (cached.state === "ready") {
        const demuxer = await pinDemuxer(cached.path, "audio");
        if (demuxer) {
          await p.cache.touch(cached.path);
          return { source: { kind: "file", path: cached.path, demuxer }, ...range };
        }
      }
      const got = await downloadEnclosure(p, row.enclosureUrl);
      if ("failure" in got) return got;
      return { ...got, ...range };
    } catch (err) {
      d.logger.warn({ err: err instanceof Error ? err.message : String(err) }, "share source");
      return { failure: "source_unavailable" };
    }
  }

  async function produce(share: Share): Promise<ShareFailure | null> {
    const prepared = await prepare(share);
    if ("failure" in prepared) return prepared.failure;
    try {
      // Clips share the data volume with the database: never build one into the last of the space.
      await mkdir(d.dir, { recursive: true });
      const fs = await statfs(d.dir).catch(() => null);
      const need =
        estimateClipBytes(prepared.endMs - prepared.startMs) + (d.headroomBytes ?? 1024 * MB);
      if (fs && fs.bavail * fs.bsize < need) {
        d.logger.warn({ needBytes: need }, "share build skipped: not enough free space");
        return "build_failed";
      }
      const r = await d.build(
        prepared.source,
        prepared.startMs,
        prepared.endMs,
        clipPath(d.dir, share.id),
        d.tools,
      );
      return r.ok ? null : r.failure;
    } catch (err) {
      d.logger.error({ err: err instanceof Error ? err.message : String(err) }, "share build");
      return "build_failed";
    } finally {
      await prepared.cleanup?.();
    }
  }

  /** Failures of builds, in memory only: they steer the public retry rule, never a row's fate. */
  const failures = new Map<string, { at: number; failure: ShareFailure; count: number }>();
  const DETERMINISTIC: ReadonlySet<ShareFailure> = new Set(["unsupported_audio", "too_large"]);

  async function run(share: Share): Promise<void> {
    const failure = await produce(share);
    d.metrics.shareClipBuilds.inc({ result: failure ?? "ok" });
    const t = d.now();
    const prev = failures.get(share.id);
    if (failure) {
      if (failures.size > 5000) failures.clear();
      failures.set(share.id, { at: t, failure, count: (prev?.count ?? 0) + 1 });
    } else {
      failures.delete(share.id);
    }
    let fresh: Share | undefined;
    try {
      fresh = d.db.select().from(shares).where(eq(shares.id, share.id)).get();
      if (fresh) {
        // Only the first build can mark a link failed; a later rebuild failure leaves the row alone.
        if (!failure) {
          d.db
            .update(shares)
            .set({ builtAt: fresh.builtAt ?? t, buildError: null })
            .where(eq(shares.id, share.id))
            .run();
        } else if (fresh.builtAt === null) {
          d.db.update(shares).set({ buildError: failure }).where(eq(shares.id, share.id)).run();
        }
      }
    } catch {
      // the row went away (user or library deleted) while the clip was being cut
    }
    // Revoked, expired or deleted while it was being cut: do not leave the clip behind.
    if (!fresh || fresh.revokedAt !== null || fresh.expiresAt <= t) {
      await rm(clipPath(d.dir, share.id), { force: true });
    }
  }

  /** A stream-only episode needs a download first: that is the heavy kind of build. */
  function isHeavy(share: Share): boolean {
    const p = d.podcasts;
    if (share.targetType !== "episode" || !p) return false;
    try {
      const row = p.queries.playbackRow([share.libraryId], share.targetId);
      return !!row && !row.copy && !row.youtube;
    } catch {
      return false;
    }
  }

  return {
    queue,
    /** Start (or join) the build. Throws `BuildBusyError` when the queue is full. */
    ensure(share: Share): Promise<void> {
      return queue.run(share.id, () => run(share), isHeavy(share));
    },
    building: (id: string) => queue.has(id),
    accepts: (id: string) => queue.accepts(id),
    /**
     * Should a public request leave this share alone for now? A deterministic failure (not audio, too
     * large) is never retried; others back off from one minute, doubling, up to an hour.
     */
    recentlyFailed(id: string): boolean {
      const f = failures.get(id);
      if (!f) return false;
      if (DETERMINISTIC.has(f.failure)) return true;
      return d.now() - f.at < Math.min(60_000 * 2 ** (f.count - 1), 3_600_000);
    },
  };
}

export type Builder = ReturnType<typeof createBuilder>;
