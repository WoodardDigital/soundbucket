/**
 * SponsorBlock lookup (YOUTUBE-ADSKIP-SPEC section 5). The server asks, never a client. Only a
 * 4..8 character hash prefix of the video id leaves the server, the response is reduced to the one
 * entry whose full hash is ours, and the result is cached. Every request goes through `safeFetch`
 * (purpose `sponsorblock`, https only). Audio is never touched: this only writes `media_segments`.
 *
 * What is looked up is decided by a `SkipSource` (Stage 2 supplies the `youtube_videos` rows). With
 * no source, or `SB_SPONSORBLOCK_ENABLED=false`, no request is ever made (hard rule 6, D3).
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, lt } from "drizzle-orm";
import { z } from "zod";
import type { Config } from "../config.js";
import { type Db, immediate } from "../db/client.js";
import { files, mediaSegments, SEGMENT_CATEGORIES, sponsorblockCache } from "../db/schema.js";
import type { Logger } from "../lib/logger.js";
import { ConsecutiveFailures, MinIntervalLimiter } from "../lib/ratelimit-min-interval.js";
import type { Metrics } from "../metrics.js";
import type { SafeFetch } from "../podcasts/safe-fetch.js";
import {
  errorBackoffMs,
  FOUND_TTL_MS,
  isVideoId,
  mapSegments,
  noneTtlMs,
  parseRetryAfter,
  type SbSegment,
  sha256Hex,
} from "./logic.js";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_PER_PASS = 25;

/** One video whose preserved file wants segments. Supplied by the YouTube source (Stage 2). */
export interface SkipCandidate {
  videoId: string;
  fileId: string;
  /** The file's own duration, for the timeline guard. */
  durationMs: number;
  /** When the video was uploaded (epoch ms), for the `none` TTL; null when unknown. */
  uploadedAt: number | null;
}

export interface SkipSource {
  /** Candidates whose check is due, oldest first. Must only list episodes with a healthy file. */
  due(now: number): SkipCandidate[];
  /** Record that this candidate was checked and when it is next due. */
  checked(c: SkipCandidate, nextAt: number): void;
  /** The YouTube video behind an episode's current file, or null (RSS episode, no video row). */
  videoOfEpisode(episodeId: string): { videoId: string; fileId: string } | null;
}

export type SyncOutcome = "found" | "none" | "mismatch" | "error" | "cached" | "backoff" | "off";

const SbEntrySegment = z.object({
  UUID: z.string().min(1).max(100),
  category: z.string(),
  actionType: z.string().optional(),
  segment: z.tuple([z.number(), z.number()]),
  votes: z.number().optional(),
  locked: z.union([z.number(), z.boolean()]).optional(),
  videoDuration: z.number().optional(),
});
const SbEntry = z.object({
  videoID: z.string().optional(),
  hash: z.string().optional(),
  segments: z.array(z.unknown()).default([]),
});
const CachedBody = z.object({
  segments: z.array(
    z.object({
      id: z.string(),
      category: z.enum(SEGMENT_CATEGORIES),
      start: z.number(),
      end: z.number(),
      votes: z.number(),
      locked: z.boolean(),
      videoDuration: z.number(),
    }),
  ),
});
const ErrorBody = z.object({ attempts: z.number().int().min(1) });

export interface SponsorBlockDeps {
  db: Db;
  /** Must be a `safeFetch` built with `httpsOnly`. */
  fetch: SafeFetch;
  cfg: Config["skip"];
  logger: Logger;
  metrics: Pick<Metrics, "sponsorblockLookups">;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function createSponsorBlock(deps: SponsorBlockDeps) {
  const { db, cfg } = deps;
  let source: SkipSource | null = null;
  const limiter = new MinIntervalLimiter({
    minMs: Math.ceil(1000 / cfg.sponsorblockRps),
    now: deps.now,
    sleep: deps.sleep,
  });

  const count = (o: SyncOutcome) => {
    if (o !== "backoff" && o !== "off") deps.metrics.sponsorblockLookups.inc({ outcome: o });
  };

  /** Store `mapped` as this file's SponsorBlock segments: upsert, and delete what upstream dropped. */
  function apply(fileId: string, mapped: ReturnType<typeof mapSegments>["segments"]): void {
    const t = deps.now();
    immediate(db, (tx) => {
      if (!tx.select({ id: files.id }).from(files).where(eq(files.id, fileId)).get()) return;
      const rows = tx
        .select()
        .from(mediaSegments)
        .where(and(eq(mediaSegments.fileId, fileId), eq(mediaSegments.source, "sponsorblock")))
        .all();
      const byUpstream = new Map(rows.map((r) => [r.upstreamId, r]));
      const keep = new Set<string>();
      for (const m of mapped) {
        const old = byUpstream.get(m.upstreamId);
        keep.add(m.upstreamId);
        // An admin-deleted segment is never resurrected by a refresh (section 8).
        if (old?.status === "deleted") continue;
        if (old) {
          tx.update(mediaSegments)
            .set({
              startMs: m.startMs,
              endMs: m.endMs,
              category: m.category,
              confidence: m.confidence,
              updatedAt: t,
            })
            .where(eq(mediaSegments.id, old.id))
            .run();
        } else {
          tx.insert(mediaSegments)
            .values({
              id: randomUUID(),
              fileId,
              startMs: m.startMs,
              endMs: m.endMs,
              category: m.category,
              source: "sponsorblock",
              confidence: m.confidence,
              upstreamId: m.upstreamId,
              status: "active",
              createdAt: t,
              updatedAt: t,
            })
            .run();
        }
      }
      const gone = rows.filter(
        (r) => r.status !== "deleted" && (r.upstreamId === null || !keep.has(r.upstreamId)),
      );
      if (gone.length > 0) {
        tx.delete(mediaSegments)
          .where(
            inArray(
              mediaSegments.id,
              gone.map((r) => r.id),
            ),
          )
          .run();
      }
    });
  }

  function putCache(
    videoId: string,
    status: "found" | "none" | "error",
    body: unknown,
    durationMs: number | null,
    expiresAt: number,
  ): void {
    const t = deps.now();
    const values = {
      videoId,
      status,
      videoDurationMs: durationMs,
      body: body === null ? null : JSON.stringify(body),
      fetchedAt: t,
      expiresAt,
    };
    db.insert(sponsorblockCache)
      .values(values)
      .onConflictDoUpdate({ target: sponsorblockCache.videoId, set: values })
      .run();
  }

  const readCache = (videoId: string) =>
    db.select().from(sponsorblockCache).where(eq(sponsorblockCache.videoId, videoId)).get();

  /** Reduce a hash-prefix response to this video's own segments (everything else is discarded). */
  function ownSegments(json: unknown, hash: string): SbSegment[] {
    if (!Array.isArray(json)) return [];
    const out: SbSegment[] = [];
    for (const raw of json) {
      const entry = SbEntry.safeParse(raw);
      if (!entry.success || entry.data.hash?.toLowerCase() !== hash) continue;
      for (const s of entry.data.segments) {
        const p = SbEntrySegment.safeParse(s);
        if (!p.success) continue;
        const d = p.data;
        const [start, end] = d.segment;
        if (d.actionType !== undefined && d.actionType !== "skip") continue;
        if (!(SEGMENT_CATEGORIES as readonly string[]).includes(d.category)) continue;
        if (!(end > start) || start < 0) continue;
        out.push({
          id: d.UUID,
          category: d.category as SbSegment["category"],
          start,
          end,
          votes: d.votes ?? 0,
          locked: d.locked === true || d.locked === 1,
          videoDuration: d.videoDuration ?? 0,
        });
      }
    }
    // Keep the cached body bounded: best-voted first, then drop until it fits.
    out.sort((a, b) => b.votes - a.votes);
    while (out.length > 0 && JSON.stringify({ segments: out }).length > MAX_BODY_BYTES) out.pop();
    return out;
  }

  async function fetchPrefix(
    videoId: string,
  ): Promise<
    | { kind: "ok"; segments: SbSegment[] }
    | { kind: "none" }
    | { kind: "error"; retryAfterMs: number | null }
  > {
    const hash = sha256Hex(videoId);
    const prefix = hash.slice(0, cfg.sponsorblockPrefixLen);
    const q = new URLSearchParams({
      categories: JSON.stringify(SEGMENT_CATEGORIES),
      actionTypes: JSON.stringify(["skip"]),
    });
    await limiter.acquire();
    try {
      const res = await deps.fetch({
        url: `${cfg.sponsorblockUrl}/api/skipSegments/${prefix}?${q.toString()}`,
        purpose: "sponsorblock",
        maxBytes: MAX_RESPONSE_BYTES,
        totalTimeoutMs: 20_000,
        headers: { accept: "application/json" },
      });
      if (res.status === 404) {
        res.destroy();
        return { kind: "none" };
      }
      if (res.status !== 200) {
        const ra = parseRetryAfter(res.headers["retry-after"], deps.now());
        res.destroy();
        if (res.status === 429) limiter.penalize(ra ?? 60_000);
        return { kind: "error", retryAfterMs: ra };
      }
      const chunks: Buffer[] = [];
      for await (const c of res.body) chunks.push(c as Buffer);
      const json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      const segments = ownSegments(json, hash);
      return segments.length > 0 ? { kind: "ok", segments } : { kind: "none" };
    } catch {
      // Host and code are in the FetchError; neither is worth a log line per video.
      return { kind: "error", retryAfterMs: null };
    }
  }

  /** Look one video up (cache first) and write its segments onto `c.fileId`. */
  async function syncFile(c: SkipCandidate): Promise<{ outcome: SyncOutcome; nextAt: number }> {
    if (!cfg.sponsorblockEnabled) return { outcome: "off", nextAt: deps.now() + FOUND_TTL_MS };
    if (!isVideoId(c.videoId)) return { outcome: "off", nextAt: deps.now() + FOUND_TTL_MS };
    const now = deps.now();
    const cached = readCache(c.videoId);
    if (cached && cached.expiresAt > now) {
      if (cached.status === "error") return { outcome: "backoff", nextAt: cached.expiresAt };
      return applyCached(c, cached.status, cached.body, true, cached.expiresAt);
    }
    const r = await fetchPrefix(c.videoId);
    const t = deps.now();
    if (r.kind === "error") {
      const prev = cached?.status === "error" ? ErrorBody.safeParse(parseJson(cached.body)) : null;
      const attempts = (prev?.success ? prev.data.attempts : 0) + 1;
      const nextAt = t + errorBackoffMs(attempts, r.retryAfterMs);
      putCache(c.videoId, "error", { attempts }, null, nextAt);
      count("error");
      return { outcome: "error", nextAt };
    }
    if (r.kind === "none") {
      const nextAt = t + noneTtlMs(t, c.uploadedAt);
      putCache(c.videoId, "none", null, null, nextAt);
      return applyCached(c, "none", null, false, nextAt);
    }
    const dur = Math.max(0, ...r.segments.map((s) => s.videoDuration));
    const nextAt = t + FOUND_TTL_MS;
    putCache(
      c.videoId,
      "found",
      { segments: r.segments },
      dur > 0 ? Math.round(dur * 1000) : null,
      nextAt,
    );
    return applyCached(c, "found", JSON.stringify({ segments: r.segments }), false, nextAt);
  }

  function applyCached(
    c: SkipCandidate,
    status: string,
    body: string | null,
    fromCache: boolean,
    nextAt: number,
  ): { outcome: SyncOutcome; nextAt: number } {
    let segs: SbSegment[] = [];
    if (status === "found") {
      const p = CachedBody.safeParse(parseJson(body));
      if (p.success) segs = p.data.segments;
    }
    const m = mapSegments(segs, c.durationMs, cfg.sponsorblockMinVotes);
    if (m.mismatch) {
      // A wrong-length copy gets nothing (and loses anything it had).
      apply(c.fileId, []);
      count("mismatch");
      return { outcome: "mismatch", nextAt };
    }
    apply(c.fileId, m.segments);
    const outcome: SyncOutcome = fromCache ? "cached" : status === "found" ? "found" : "none";
    count(outcome);
    return { outcome, nextAt };
  }

  return {
    /** Stage 2 plugs its `youtube_videos` rows in here. Until then nothing is ever looked up. */
    setSource(s: SkipSource | null): void {
      source = s;
    },
    syncFile,
    /** The queue pass that follows the preserve worker. */
    async runPass(): Promise<{ checked: number }> {
      if (!cfg.sponsorblockEnabled || !source) return { checked: 0 };
      const fails = new ConsecutiveFailures(3);
      let checked = 0;
      for (const c of source.due(deps.now()).slice(0, MAX_PER_PASS)) {
        try {
          const r = await syncFile(c);
          if (r.outcome === "error") {
            fails.failure();
            if (fails.tripped) break;
          } else fails.success();
          if (r.outcome !== "off") source.checked(c, r.nextAt);
          checked++;
        } catch {
          deps.logger.warn("sponsorblock sync failed");
          fails.failure();
          if (fails.tripped) break;
        }
      }
      return { checked };
    },
    /** Admin "Refresh segments": forget the cached answer so the next pass asks again. No download. */
    refreshEpisode(episodeId: string): boolean {
      const v = source?.videoOfEpisode(episodeId);
      if (!v) return false;
      db.delete(sponsorblockCache).where(eq(sponsorblockCache.videoId, v.videoId)).run();
      return true;
    },
    /** Housekeeping: admin-deleted tombstones go after 30 days; expired cache rows after a month. */
    purge(now: number): void {
      const cut = now - 30 * 86_400_000;
      db.delete(mediaSegments)
        .where(and(eq(mediaSegments.status, "deleted"), lt(mediaSegments.updatedAt, cut)))
        .run();
      db.delete(sponsorblockCache).where(lt(sponsorblockCache.expiresAt, cut)).run();
    },
  };
}

function parseJson(s: string | null): unknown {
  if (s === null) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

export type SponsorBlock = ReturnType<typeof createSponsorBlock>;
