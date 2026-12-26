/**
 * Remote fetch workers (YOUTUBE-ADSKIP-SPEC section 10): tokens, the job lease lifecycle and the
 * chunked upload. The worker is a credential-free, outbound-only fetcher; it can see only the job it
 * claimed. Nothing here talks to YouTube.
 *
 * Tokens: `sbw_<43 base64url chars>`; only `sha256(token)` is stored, looked up by hash and compared
 * with `timingSafeEqual`. A token is accepted only on `/api/worker/v1/*` (the session hook skips those
 * routes and every other route knows nothing of worker tokens).
 *
 * Leases: a claim takes a lease (`SB_YT_LEASE_SECONDS`), every heartbeat or chunk extends it up to the
 * hard cap `SB_YT_JOB_TIMEOUT_MIN` from the claim. Expired leases are returned to the queue by `sweep`
 * (`attempts + 1`, backoff), never by `recoverInterrupted`: the lease, not the episode state, decides
 * who owns a remote job.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm, stat, truncate } from "node:fs/promises";
import { join } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { YoutubeWorkerInfo } from "@soundbucket/api";
import { and, asc, eq, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import { RateLimiter } from "../auth/rate-limit.js";
import type { YoutubeSettings } from "../config.js";
import { type Db, immediate } from "../db/client.js";
import {
  fetchWorkers,
  podcasts,
  youtubeJobs,
  youtubeSources,
  youtubeVideos,
} from "../db/schema.js";
import { HttpError } from "../http/errors.js";
import type { Metrics } from "../metrics.js";
import { BACKEND_WIDE_CODES, type YoutubeErrorCode } from "./backend.js";
import { isYoutubeVideoId } from "./input.js";

export const WORKER_PROTOCOL = 1;
const MIN = 60_000;
const MB = 1024 * 1024;
/** A worker polls at least every ~30 s; this is "online". */
export const WORKER_ONLINE_MS = 90_000;
const LIST_RESULT_MAX = 2 * MB;
const TOKEN_RE = /^sbw_[A-Za-z0-9_-]{43}$/;
const MAX_ATTEMPTS = 4;

export const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

/** Codes a worker may report (9.7); anything else is a 400. */
const REPORTABLE: ReadonlySet<string> = new Set<YoutubeErrorCode>([
  "bot_check",
  "rate_limited",
  "extractor_broken",
  "video_unavailable",
  "live_not_ended",
  "too_long",
  "too_large",
  "no_audio",
  "network",
  "timeout",
  "list_failed",
]);

export interface ListPayload {
  mode: "resolve" | "list";
  kind: "channel" | "playlist" | "handle";
  id?: string;
  handle?: string;
  limit?: number;
}

export interface AudioOptions {
  videoId: string;
  audioOnly: boolean;
  maxBytes: number;
  maxMinutes: number | null;
  expectedDurationMs: number | null;
}

export interface WorkerHooks {
  /** YouTube is on and the remote backend is the selected one. */
  active(): boolean;
  blockedUntil(): number | null;
  noteFailure(code: YoutubeErrorCode, retryAfterSec?: number): number | null;
  noteSuccess(): void;
  /** Hourly cap and spacing of audio downloads: when they may next start, or null. */
  gate(): number | null;
  noteStart(): void;
  /** What an audio job for this episode needs, or null when the episode is not a wanted YouTube video. */
  audioOptions(episodeId: string): AudioOptions | null;
  finish(a: {
    episodeId: string;
    path: string;
    expectedDurationMs: number | null;
    maxBytes: number;
  }): ReturnType<import("../podcasts/preserve.js").Preserve["finishUploaded"]>;
  setExactDate(episodeId: string, uploadedAt: number): void;
  /** Make the preserve worker look at the episode now (a terminal result is waiting for it). */
  nudge(episodeId: string): void;
}

export interface WorkerDeps {
  db: Db;
  cfg: YoutubeSettings;
  now: () => number;
  random: () => number;
  metrics: Pick<Metrics, "youtubeJobs" | "youtubeJobDuration" | "youtubeFetchBytes">;
  /** `<tmp>/youtube/uploads`. */
  uploadDir: string;
  hooks: WorkerHooks;
  sleep?: (ms: number) => Promise<void>;
  /** An upload that sends nothing for this long is dropped. */
  uploadIdleMs?: number;
  /** Minimum average chunk throughput once `uploadSlowGraceMs` has passed (default 16 KiB/s). */
  uploadMinBytesPerSec?: number;
  /** Grace before the average-throughput rule applies (default 30 s). */
  uploadSlowGraceMs?: number;
  /** How often the throughput rule is checked (default 5 s). */
  uploadSlowCheckMs?: number;
}

export type Worker = typeof fetchWorkers.$inferSelect;
type Job = typeof youtubeJobs.$inferSelect;

export type ClaimResult =
  | { kind: "job"; job: Record<string, unknown> }
  | { kind: "none"; retryAfterSec: number | null };

const err = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  new HttpError(status, code, message, {}, extra);

export function createWorkers(deps: WorkerDeps) {
  const { db, cfg, now, hooks } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const idleMs = deps.uploadIdleMs ?? 30_000;
  const minBps = deps.uploadMinBytesPerSec ?? 16 * 1024;
  const slowGraceMs = deps.uploadSlowGraceMs ?? 30_000;
  const slowCheckMs = deps.uploadSlowCheckMs ?? 5_000;
  const limiter = new RateLimiter({ limit: cfg.workerRpm, windowMs: MIN, now });
  const hardCapMs = cfg.jobTimeoutMinutes * MIN;
  const leaseMs = cfg.leaseSeconds * 1000;
  const writing = new Set<string>(); // jobs with a chunk being written
  const finishing = new Set<string>(); // jobs in the server-side finish step
  const lastTouch = new Map<string, number>();

  const partPath = (jobId: string) => join(deps.uploadDir, `${jobId}.part`);
  const dropPart = (jobId: string) => rm(partPath(jobId), { force: true });
  /** Back to the queue, lease cleared, no attempt spent. */
  const requeued = () => ({
    state: "queued" as const,
    leaseId: null,
    workerId: null,
    leaseExpiresAt: null,
    claimedAt: null,
    receivedBytes: 0,
    nextAt: now(),
    updatedAt: now(),
  });
  const backoff = (attempts: number) =>
    Math.min(2 ** attempts * MIN, 6 * 60 * MIN) * (0.9 + 0.2 * deps.random());

  // --- admin: tokens ------------------------------------------------------------------------------

  const view = (w: Worker): YoutubeWorkerInfo => {
    const t = now();
    const job = db
      .select()
      .from(youtubeJobs)
      .where(
        and(
          eq(youtubeJobs.workerId, w.id),
          inArray(youtubeJobs.state, ["leased", "uploading"]),
          sql`${youtubeJobs.leaseExpiresAt} > ${t}`,
        ),
      )
      .get();
    return {
      id: w.id,
      label: w.label,
      online: w.revokedAt === null && w.lastSeenAt !== null && t - w.lastSeenAt < WORKER_ONLINE_MS,
      createdAt: w.createdAt,
      lastSeenAt: w.lastSeenAt,
      lastSeenAgoSec:
        w.lastSeenAt === null ? null : Math.max(0, Math.round((t - w.lastSeenAt) / 1000)),
      version: w.version,
      ytdlpVersion: w.ytdlpVersion,
      revokedAt: w.revokedAt,
      currentJob: job
        ? { kind: job.kind, state: job.state as "leased" | "uploading", since: job.claimedAt }
        : null,
    };
  };

  const byId = (id: string) => db.select().from(fetchWorkers).where(eq(fetchWorkers.id, id)).get();

  function create(actorUserId: string | null, label: string) {
    const token = `sbw_${randomBytes(32).toString("base64url")}`;
    const row: Worker = {
      id: randomUUID(),
      label,
      tokenHash: sha256Hex(token),
      scope: "youtube_fetch",
      createdBy: actorUserId,
      createdAt: now(),
      lastSeenAt: null,
      version: null,
      ytdlpVersion: null,
      revokedAt: null,
    };
    db.insert(fetchWorkers).values(row).run();
    return { worker: view(row), token };
  }

  const list = (opts: { includeRevoked?: boolean } = {}): YoutubeWorkerInfo[] =>
    db
      .select()
      .from(fetchWorkers)
      .orderBy(asc(fetchWorkers.createdAt))
      .all()
      .filter((w) => opts.includeRevoked || w.revokedAt === null)
      .map(view);

  function rename(id: string, label: string): YoutubeWorkerInfo | null {
    db.update(fetchWorkers).set({ label }).where(eq(fetchWorkers.id, id)).run();
    const w = byId(id);
    return w ? view(w) : null;
  }

  /** Immediate: the token stops working and its leases go back to the queue (no attempt spent). */
  async function revoke(id: string): Promise<boolean> {
    const w = byId(id);
    if (!w || w.revokedAt !== null) return false;
    // A job the server is finishing right now is left to `complete`, which settles it either way;
    // requeueing it (and deleting its file) underneath the finish step would race it.
    const held = db
      .select({ id: youtubeJobs.id })
      .from(youtubeJobs)
      .where(and(eq(youtubeJobs.workerId, id), inArray(youtubeJobs.state, ["leased", "uploading"])))
      .all()
      .filter((j) => !finishing.has(j.id));
    immediate(db, (tx) => {
      tx.update(fetchWorkers).set({ revokedAt: now() }).where(eq(fetchWorkers.id, id)).run();
      if (held.length === 0) return;
      tx.update(youtubeJobs)
        .set(requeued())
        .where(
          and(
            eq(youtubeJobs.workerId, id),
            inArray(youtubeJobs.state, ["leased", "uploading"]),
            inArray(
              youtubeJobs.id,
              held.map((j) => j.id),
            ),
          ),
        )
        .run();
    });
    for (const j of held) await dropPart(j.id);
    return true;
  }

  async function rotate(actorUserId: string | null, id: string) {
    const old = byId(id);
    if (!old || old.revokedAt !== null) return null;
    const made = create(actorUserId, old.label);
    await revoke(id);
    return made;
  }

  // --- auth ----------------------------------------------------------------------------------------

  /**
   * Resolve a bearer token. Never throws; the caller counts failures per IP. A token that is not
   * shaped like ours is refused without touching the database.
   */
  function authenticate(
    header: string | undefined,
  ): { ok: true; worker: Worker } | { ok: false; reason: "invalid" | "revoked" } {
    const m = /^Bearer (\S+)$/.exec(header ?? "");
    const token = m?.[1];
    if (!token || !TOKEN_RE.test(token)) return { ok: false, reason: "invalid" };
    const hash = sha256Hex(token);
    const row = db.select().from(fetchWorkers).where(eq(fetchWorkers.tokenHash, hash)).get();
    if (!row) return { ok: false, reason: "invalid" };
    const a = Buffer.from(row.tokenHash, "hex");
    const b = Buffer.from(hash, "hex");
    if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "invalid" };
    if (row.scope !== "youtube_fetch") return { ok: false, reason: "invalid" };
    if (row.revokedAt !== null) return { ok: false, reason: "revoked" };
    return { ok: true, worker: row };
  }

  /** Per-token request limit. */
  const rateLimit = (workerId: string) => limiter.hit(workerId);

  /** Record that the worker was seen; true the first time ever (the route audits it). */
  function touch(w: Worker, info?: { version?: string; ytdlpVersion?: string }): boolean {
    const t = now();
    const first = w.lastSeenAt === null;
    const last = lastTouch.get(w.id) ?? 0;
    if (!first && !info && t - last < 5000) return false;
    lastTouch.set(w.id, t);
    db.update(fetchWorkers)
      .set({
        lastSeenAt: t,
        ...(info?.version ? { version: info.version.slice(0, 40) } : {}),
        ...(info?.ytdlpVersion ? { ytdlpVersion: info.ytdlpVersion.slice(0, 40) } : {}),
      })
      .where(eq(fetchWorkers.id, w.id))
      .run();
    w.lastSeenAt = t;
    return first;
  }

  /** Is any live worker around (seen recently, not revoked)? */
  const anyOnline = (): boolean => {
    const t = now();
    return (
      db
        .select({ id: fetchWorkers.id })
        .from(fetchWorkers)
        .where(
          and(
            sql`${fetchWorkers.revokedAt} IS NULL`,
            isNotNull(fetchWorkers.lastSeenAt),
            sql`${fetchWorkers.lastSeenAt} > ${t - WORKER_ONLINE_MS}`,
          ),
        )
        .limit(1)
        .get() !== undefined
    );
  };

  const anyWorker = (): boolean =>
    db
      .select({ id: fetchWorkers.id })
      .from(fetchWorkers)
      .where(sql`${fetchWorkers.revokedAt} IS NULL`)
      .limit(1)
      .get() !== undefined;

  // --- the lease lifecycle ---------------------------------------------------------------------------

  const jobById = (id: string) => db.select().from(youtubeJobs).where(eq(youtubeJobs.id, id)).get();

  /** Requeue or fail the leases that ran out. Called from the scheduler and before every claim. */
  async function sweep(): Promise<number> {
    const t = now();
    const expired = db
      .select()
      .from(youtubeJobs)
      .where(
        and(
          inArray(youtubeJobs.state, ["leased", "uploading"]),
          or(
            lte(youtubeJobs.leaseExpiresAt, t),
            sql`${youtubeJobs.claimedAt} IS NOT NULL AND ${youtubeJobs.claimedAt} + ${hardCapMs} <= ${t}`,
          ),
        ),
      )
      .all()
      .filter((j) => !finishing.has(j.id));
    for (const j of expired) {
      await dropPart(j.id);
      const attempts = j.attempts + 1;
      const dead = j.kind === "list" || attempts >= MAX_ATTEMPTS;
      db.update(youtubeJobs)
        .set(
          dead
            ? {
                // Kept `workerId`: the waiter or the next acquire reports it once, then it is closed.
                state: "failed",
                errorCode: "lease_expired",
                attempts,
                receivedBytes: 0,
                leaseExpiresAt: null,
                updatedAt: t,
              }
            : {
                state: "queued",
                errorCode: "lease_expired",
                attempts,
                leaseId: null,
                workerId: null,
                leaseExpiresAt: null,
                claimedAt: null,
                receivedBytes: 0,
                nextAt: Math.round(t + backoff(attempts)),
                updatedAt: t,
              },
        )
        .where(eq(youtubeJobs.id, j.id))
        .run();
      deps.metrics.youtubeJobs.inc({ backend: "ytdlp_remote", outcome: "lease_expired" });
      if (dead && j.episodeId) hooks.nudge(j.episodeId);
    }
    // Housekeeping: finished list jobs and old closed audio jobs.
    db.delete(youtubeJobs)
      .where(
        and(
          eq(youtubeJobs.kind, "list"),
          inArray(youtubeJobs.state, ["done", "failed", "cancelled"]),
          sql`${youtubeJobs.updatedAt} < ${t - 60 * MIN}`,
        ),
      )
      .run();
    db.delete(youtubeJobs)
      .where(
        and(
          eq(youtubeJobs.kind, "audio"),
          inArray(youtubeJobs.state, ["done", "cancelled"]),
          sql`${youtubeJobs.updatedAt} < ${t - 14 * 24 * 60 * MIN}`,
        ),
      )
      .run();
    return expired.length;
  }

  const extend = (j: Job): number => Math.min(now() + leaseMs, (j.claimedAt ?? now()) + hardCapMs);

  type Held = { ok: true; job: Job } | { ok: false; error: HttpError };

  /**
   * The job as the caller's lease holds it. A job that does not exist or was cancelled answers
   * `cancelled`; a job that exists but is not held by this worker under this lease answers
   * `lease_lost` and nothing else about it.
   */
  function held(worker: Worker, jobId: string, leaseId: string | undefined): Held {
    const j = jobById(jobId);
    if (!j || j.state === "cancelled") {
      return { ok: false, error: err(409, "cancelled", "The job was cancelled.") };
    }
    const t = now();
    const live =
      j.workerId === worker.id &&
      leaseId !== undefined &&
      j.leaseId === leaseId &&
      (j.state === "leased" || j.state === "uploading") &&
      (j.leaseExpiresAt ?? 0) > t &&
      (j.claimedAt ?? t) + hardCapMs > t;
    if (!live) return { ok: false, error: err(409, "lease_lost", "The lease is gone.") };
    if (!hooks.active()) {
      // YouTube was turned off (or another backend chosen) while the job was out: nothing more is
      // accepted for it. It goes back to the queue (no attempt spent) and waits for the remote
      // backend to be on again.
      if (!writing.has(j.id) && !finishing.has(j.id)) {
        db.update(youtubeJobs)
          .set(requeued())
          .where(and(eq(youtubeJobs.id, j.id), eq(youtubeJobs.leaseId, leaseId)))
          .run();
        void dropPart(j.id).catch(() => undefined);
      }
      return { ok: false, error: err(409, "lease_lost", "The lease is gone.") };
    }
    return { ok: true, job: j };
  }
  /** Only while the job is still held under the same lease (a sweep or revoke may have taken it). */
  const stillHeld = (j: Job) =>
    and(
      eq(youtubeJobs.id, j.id),
      eq(youtubeJobs.leaseId, j.leaseId ?? ""),
      eq(youtubeJobs.workerId, j.workerId ?? ""),
      inArray(youtubeJobs.state, ["leased", "uploading"]),
    );
  const must = (h: Held): Job => {
    if (!h.ok) throw h.error;
    return h.job;
  };

  function audioPayload(j: Job, o: AudioOptions): Record<string, unknown> {
    return {
      jobId: j.id,
      leaseId: j.leaseId,
      kind: "audio",
      videoId: o.videoId,
      options: {
        audioOnly: o.audioOnly,
        maxBytes: o.maxBytes,
        maxSeconds: o.maxMinutes === null ? null : o.maxMinutes * 60,
      },
      leaseExpiresAt: j.leaseExpiresAt,
    };
  }
  function listPayload(j: Job): Record<string, unknown> | null {
    let p: ListPayload;
    try {
      p = JSON.parse(j.payload ?? "") as ListPayload;
    } catch {
      return null;
    }
    return {
      jobId: j.id,
      leaseId: j.leaseId,
      kind: "list",
      source: p,
      leaseExpiresAt: j.leaseExpiresAt,
    };
  }

  /** One claim attempt (no waiting). A worker holds at most one audio job; list jobs ride alongside. */
  async function claimOnce(w: Worker, kinds: ("audio" | "list")[]): Promise<ClaimResult> {
    await sweep();
    const t = now();
    if (!hooks.active()) return { kind: "none", retryAfterSec: 60 };
    const blocked = hooks.blockedUntil();
    if (blocked !== null) {
      return { kind: "none", retryAfterSec: Math.max(1, Math.ceil((blocked - t) / 1000)) };
    }
    const liveAudio = db
      .select()
      .from(youtubeJobs)
      .where(
        and(
          eq(youtubeJobs.backend, "ytdlp_remote"),
          eq(youtubeJobs.kind, "audio"),
          inArray(youtubeJobs.state, ["leased", "uploading"]),
          sql`${youtubeJobs.leaseExpiresAt} > ${t}`,
        ),
      )
      .all();
    let retryAfter: number | null = null;
    const out = immediate(db, (tx): Record<string, unknown> | null => {
      const candidates = tx
        .select()
        .from(youtubeJobs)
        .where(
          and(
            eq(youtubeJobs.backend, "ytdlp_remote"),
            eq(youtubeJobs.state, "queued"),
            lte(youtubeJobs.nextAt, t),
            inArray(youtubeJobs.kind, kinds),
          ),
        )
        .orderBy(
          sql`${youtubeJobs.kind} = 'list' DESC`,
          asc(youtubeJobs.nextAt),
          asc(youtubeJobs.createdAt),
        )
        .limit(20)
        .all();
      for (const c of candidates) {
        const lease = {
          state: "leased" as const,
          leaseId: randomUUID(),
          workerId: w.id,
          leaseExpiresAt: t + leaseMs,
          claimedAt: t,
          receivedBytes: 0,
          updatedAt: t,
        };
        if (c.kind === "list") {
          tx.update(youtubeJobs).set(lease).where(eq(youtubeJobs.id, c.id)).run();
          return listPayload({ ...c, ...lease });
        }
        if (liveAudio.length >= cfg.concurrency || liveAudio.some((j) => j.workerId === w.id)) {
          retryAfter = 30;
          continue;
        }
        const o = c.episodeId ? hooks.audioOptions(c.episodeId) : null;
        if (!o) {
          tx.update(youtubeJobs)
            .set({ state: "cancelled", updatedAt: t })
            .where(eq(youtubeJobs.id, c.id))
            .run();
          continue;
        }
        const gate = hooks.gate();
        if (gate !== null) {
          retryAfter = Math.max(1, Math.ceil((gate - t) / 1000));
          continue;
        }
        tx.update(youtubeJobs).set(lease).where(eq(youtubeJobs.id, c.id)).run();
        hooks.noteStart();
        return audioPayload({ ...c, ...lease }, o);
      }
      return null;
    });
    if (out) return { kind: "job", job: out };
    // Idempotent claim: the lease this worker already holds (a restart resumes its upload).
    const mine = liveAudio.find((j) => j.workerId === w.id);
    if (mine && kinds.includes("audio") && mine.episodeId) {
      const o = hooks.audioOptions(mine.episodeId);
      if (o) return { kind: "job", job: audioPayload(mine, o) };
    }
    return { kind: "none", retryAfterSec: retryAfter };
  }

  /** Long-poll for a job. `waitMs` 0 answers at once. */
  async function claim(
    w: Worker,
    kinds: ("audio" | "list")[],
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<ClaimResult> {
    const until = now() + waitMs;
    for (;;) {
      const r = await claimOnce(w, kinds);
      if (r.kind === "job" || r.retryAfterSec !== null) return r;
      if (now() >= until || signal?.aborted) return r;
      await sleep(Math.min(1000, Math.max(50, until - now())));
      touch(w);
    }
  }

  function heartbeat(w: Worker, jobId: string, leaseId: string | undefined) {
    const j = must(held(w, jobId, leaseId));
    const exp = extend(j);
    db.update(youtubeJobs)
      .set({ leaseExpiresAt: exp, updatedAt: now() })
      .where(eq(youtubeJobs.id, j.id))
      .run();
    return { leaseExpiresAt: exp };
  }

  function uploadStatus(w: Worker, jobId: string, leaseId: string | undefined) {
    const j = must(held(w, jobId, leaseId));
    if (j.kind !== "audio") throw err(409, "wrong_kind", "This job takes no upload.");
    return { receivedBytes: j.receivedBytes };
  }

  /** The upload of one chunk, appended at `offset` (which must be what the server has). */
  async function putChunk(a: {
    worker: Worker;
    jobId: string;
    leaseId: string | undefined;
    offset: number;
    contentLength: number;
    body: Readable;
    signal?: AbortSignal;
  }): Promise<{ receivedBytes: number; duplicate: boolean }> {
    const drop = () => {
      a.body.resume();
    };
    let j: Job;
    try {
      j = must(held(a.worker, a.jobId, a.leaseId));
    } catch (e) {
      drop();
      throw e;
    }
    try {
      if (j.kind !== "audio") throw err(409, "wrong_kind", "This job takes no upload.");
      if (a.contentLength <= 0 || a.contentLength > cfg.uploadChunkBytes) {
        throw err(413, "chunk_too_large", "Send chunks of at most the limit from hello.", {
          maxChunkBytes: cfg.uploadChunkBytes,
        });
      }
      const received = j.receivedBytes;
      if (a.offset < received && a.offset + a.contentLength <= received) {
        drop();
        return { receivedBytes: received, duplicate: true }; // a retry of a chunk already stored
      }
      if (a.offset !== received) {
        throw err(409, "bad_offset", "That is not where the upload stands.", {
          expectedOffset: received,
        });
      }
      const o = j.episodeId ? hooks.audioOptions(j.episodeId) : null;
      if (!o || received + a.contentLength > o.maxBytes) {
        if (o) failTerminal(j, "too_large");
        throw err(413, "too_large", "The file is over the size limit.");
      }
      if (writing.has(j.id)) throw err(409, "upload_in_progress", "Another chunk is arriving.");
      // The file is being checked and stored: not one more byte may change it.
      if (finishing.has(j.id)) {
        throw err(409, "upload_in_progress", "The server is still busy with this job.");
      }
    } catch (e) {
      drop();
      throw e;
    }
    writing.add(j.id);
    try {
      await mkdir(deps.uploadDir, { recursive: true });
      const path = partPath(j.id);
      if (j.receivedBytes === 0) await rm(path, { force: true });
      else {
        const size = await stat(path).then(
          (s) => s.size,
          () => -1,
        );
        if (size < j.receivedBytes) {
          db.update(youtubeJobs).set({ receivedBytes: 0 }).where(eq(youtubeJobs.id, j.id)).run();
          throw err(409, "bad_offset", "The partial upload was lost; start again.", {
            expectedOffset: 0,
          });
        }
        await truncate(path, j.receivedBytes); // drop what an interrupted chunk left behind
      }
      let n = 0;
      let timer: NodeJS.Timeout | undefined;
      const ac = new AbortController();
      const bump = () => {
        clearTimeout(timer);
        timer = setTimeout(() => ac.abort(new Error("idle")), idleMs);
      };
      bump();
      // A trickling upload (a byte now and then keeps the idle timer alive) must not hold the slot:
      // after the grace period the average rate must stay above the minimum, as in the slow-body rule of the podcast fetcher.
      const startedMs = Date.now();
      const slowTimer = setInterval(() => {
        const elapsed = Date.now() - startedMs;
        if (elapsed >= slowGraceMs && n < (minBps * elapsed) / 1000) {
          ac.abort(new Error("too slow"));
        }
      }, slowCheckMs);
      slowTimer.unref();
      a.signal?.addEventListener("abort", () => ac.abort(new Error("aborted")), { once: true });
      const count = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          n += chunk.length;
          bump();
          cb(n > a.contentLength ? new Error("too long") : null, chunk);
        },
      });
      try {
        await pipeline(a.body, count, createWriteStream(path, { flags: "a" }), {
          signal: ac.signal,
        });
      } catch {
        await truncate(path, j.receivedBytes).catch(() => undefined);
        throw err(400, "bad_chunk", "The chunk did not arrive intact.");
      } finally {
        clearTimeout(timer);
        clearInterval(slowTimer);
      }
      if (n !== a.contentLength) {
        await truncate(path, j.receivedBytes).catch(() => undefined);
        throw err(400, "bad_chunk", "The chunk did not arrive intact.");
      }
      const total = j.receivedBytes + n;
      const moved = db
        .update(youtubeJobs)
        .set({
          receivedBytes: total,
          state: "uploading",
          leaseExpiresAt: extend(j),
          updatedAt: now(),
        })
        .where(and(stillHeld(j), sql`${youtubeJobs.leaseExpiresAt} > ${now()}`))
        .run().changes;
      if (moved === 0) {
        // The lease ran out (or was revoked) while the chunk was arriving: it counts for nothing.
        throw err(409, "lease_lost", "The lease is gone.");
      }
      deps.metrics.youtubeFetchBytes.inc({ backend: "ytdlp_remote" }, n);
      return { receivedBytes: total, duplicate: false };
    } finally {
      writing.delete(j.id);
    }
  }

  async function hashFile(path: string): Promise<string> {
    const h = createHash("sha256");
    for await (const c of createReadStream(path)) h.update(c as Buffer);
    return h.digest("hex");
  }

  const outcomeOf = (code: string): string =>
    code === "video_unavailable"
      ? "unavailable"
      : code === "too_long" || code === "too_large"
        ? "too_long"
        : code === "bot_check" ||
            code === "rate_limited" ||
            code === "extractor_broken" ||
            code === "network"
          ? code
          : "failed";

  /** Close a job as failed for good; the episode learns of it at its next acquire. */
  function failTerminal(j: Job, code: string): void {
    db.update(youtubeJobs)
      .set({ state: "failed", errorCode: code, leaseExpiresAt: null, updatedAt: now() })
      .where(eq(youtubeJobs.id, j.id))
      .run();
    void dropPart(j.id).catch(() => undefined);
    deps.metrics.youtubeJobs.inc({ backend: "ytdlp_remote", outcome: outcomeOf(code) });
    if (j.episodeId) hooks.nudge(j.episodeId);
  }

  /** The worker finished and says what it has. The server verifies it all: the worker is not trusted. */
  async function complete(
    w: Worker,
    jobId: string,
    body: {
      leaseId?: string;
      sha256?: string;
      size?: number;
      uploadedAt?: number;
      stdout?: string;
    },
  ): Promise<{ ok: true }> {
    const prior = jobById(jobId);
    // Idempotent: a repeated complete of a finished job by its holder is the same success.
    if (
      prior?.state === "done" &&
      prior.workerId === w.id &&
      prior.leaseId === body.leaseId &&
      body.leaseId !== undefined
    ) {
      return { ok: true };
    }
    const j = must(held(w, jobId, body.leaseId));
    if (j.kind === "list") {
      if (typeof body.stdout !== "string" || Buffer.byteLength(body.stdout) > LIST_RESULT_MAX) {
        throw err(422, "bad_result", "The listing is missing or too large.");
      }
      db.update(youtubeJobs)
        .set({
          state: "done",
          result: JSON.stringify({ stdout: body.stdout }),
          leaseExpiresAt: null,
          updatedAt: now(),
        })
        .where(eq(youtubeJobs.id, j.id))
        .run();
      deps.metrics.youtubeJobs.inc({ backend: "ytdlp_remote", outcome: "ok" });
      return { ok: true };
    }
    if (!j.episodeId) throw err(409, "cancelled", "The job was cancelled.");
    const o = hooks.audioOptions(j.episodeId);
    if (!o) {
      db.update(youtubeJobs)
        .set({ state: "cancelled", updatedAt: now() })
        .where(eq(youtubeJobs.id, j.id))
        .run();
      await dropPart(j.id);
      throw err(409, "cancelled", "The job was cancelled.");
    }
    if (writing.has(j.id) || finishing.has(j.id)) {
      throw err(409, "upload_in_progress", "The server is still busy with this job.");
    }
    // Taken before the first await, so a second `complete` (or a chunk, or `fail`) for the same job
    // cannot run alongside this one and touch the file while it is checked and stored.
    finishing.add(j.id);
    try {
      const path = partPath(j.id);
      const size = await stat(path).then(
        (s) => s.size,
        () => -1,
      );
      if (!Number.isSafeInteger(body.size) || body.size !== j.receivedBytes || size !== body.size) {
        throw err(409, "incomplete", "The upload is not complete.", {
          receivedBytes: j.receivedBytes,
        });
      }
      db.update(youtubeJobs)
        .set({ leaseExpiresAt: extend(j), updatedAt: now() })
        .where(eq(youtubeJobs.id, j.id))
        .run();
      const digest = await hashFile(path);
      if (typeof body.sha256 !== "string" || digest !== body.sha256.toLowerCase()) {
        // Start the upload over rather than trust bytes that do not match.
        await dropPart(j.id);
        db.update(youtubeJobs).set({ receivedBytes: 0 }).where(eq(youtubeJobs.id, j.id)).run();
        throw err(422, "checksum_mismatch", "The file does not match its checksum.");
      }
      const res = await hooks.finish({
        episodeId: j.episodeId,
        path,
        expectedDurationMs: o.expectedDurationMs,
        maxBytes: o.maxBytes,
      });
      const t = now();
      if (res.ok) {
        if (
          typeof body.uploadedAt === "number" &&
          Number.isFinite(body.uploadedAt) &&
          body.uploadedAt >= Date.UTC(2005, 3, 23) &&
          body.uploadedAt <= t + 86_400_000
        ) {
          hooks.setExactDate(j.episodeId, Math.round(body.uploadedAt));
        }
        db.update(youtubeJobs)
          .set({
            state: "done",
            errorCode: null,
            leaseExpiresAt: null,
            attempts: j.attempts + 1,
            updatedAt: t,
          })
          .where(eq(youtubeJobs.id, j.id))
          .run();
        hooks.noteSuccess();
        deps.metrics.youtubeJobs.inc({ backend: "ytdlp_remote", outcome: "ok" });
        deps.metrics.youtubeJobDuration.observe(
          { backend: "ytdlp_remote" },
          (t - (j.claimedAt ?? t)) / 1000,
        );
        return { ok: true };
      }
      await dropPart(j.id);
      if (res.reason === "busy") {
        throw err(409, "upload_in_progress", "The server is still busy with this episode.");
      }
      if (res.reason === "gone") {
        db.update(youtubeJobs)
          .set({ state: "cancelled", updatedAt: t })
          .where(eq(youtubeJobs.id, j.id))
          .run();
        throw err(409, "cancelled", "The job was cancelled.");
      }
      // The episode has already been dealt with (`handleFailure`); the job only needs to follow.
      db.update(youtubeJobs)
        .set(
          res.terminal
            ? {
                state: "failed",
                workerId: null,
                errorCode: res.code,
                leaseExpiresAt: null,
                updatedAt: t,
              }
            : {
                state: "queued",
                leaseId: null,
                workerId: null,
                leaseExpiresAt: null,
                claimedAt: null,
                receivedBytes: 0,
                attempts: j.attempts + 1,
                errorCode: res.code,
                nextAt: Math.round(t + backoff(j.attempts + 1)),
                updatedAt: t,
              },
        )
        .where(eq(youtubeJobs.id, j.id))
        .run();
      deps.metrics.youtubeJobs.inc({ backend: "ytdlp_remote", outcome: "failed" });
      throw err(422, "rejected", "The file was not accepted.", { reason: res.code });
    } finally {
      finishing.delete(j.id);
    }
  }

  /** The worker could not do the job. */
  function fail(
    w: Worker,
    jobId: string,
    body: { leaseId?: string; code: string; retryable: boolean; detail?: string },
  ): { ok: true; retryAfterSec?: number } {
    if (!REPORTABLE.has(body.code)) throw err(400, "invalid_request", "code: unknown failure code");
    const j = must(held(w, jobId, body.leaseId));
    if (writing.has(j.id) || finishing.has(j.id)) {
      throw err(409, "upload_in_progress", "The server is still busy with this job.");
    }
    const code = body.code as YoutubeErrorCode;
    const t = now();
    void dropPart(j.id).catch(() => undefined);
    const reset = {
      leaseId: null,
      leaseExpiresAt: null,
      claimedAt: null,
      receivedBytes: 0,
      errorCode: code,
      updatedAt: t,
    } as const;
    if (j.kind === "list") {
      // The waiting caller reports it (and feeds the circuit breaker once, through `guarded`).
      db.update(youtubeJobs)
        .set({ state: "failed", errorCode: code, leaseExpiresAt: null, updatedAt: t })
        .where(eq(youtubeJobs.id, j.id))
        .run();
      return { ok: true };
    }
    if (BACKEND_WIDE_CODES.has(code)) {
      // The IP is the problem, not the video: block the backend, spend no attempt.
      const until = hooks.noteFailure(code, undefined) ?? t + 15 * MIN;
      const retries = j.botRetries + 1;
      if (retries > cfg.botRetryMax) {
        db.update(youtubeJobs)
          .set({ ...reset, state: "failed", botRetries: retries })
          .where(eq(youtubeJobs.id, j.id))
          .run();
        if (j.episodeId) hooks.nudge(j.episodeId);
      } else {
        db.update(youtubeJobs)
          .set({ ...reset, state: "queued", workerId: null, botRetries: retries, nextAt: until })
          .where(eq(youtubeJobs.id, j.id))
          .run();
      }
      deps.metrics.youtubeJobs.inc({ backend: "ytdlp_remote", outcome: code });
      return { ok: true, retryAfterSec: Math.max(1, Math.ceil((until - t) / 1000)) };
    }
    const attempts = j.attempts + 1;
    const transient = code === "network" || code === "timeout" || code === "extractor_broken";
    if (body.retryable && transient && attempts < MAX_ATTEMPTS) {
      hooks.noteFailure(code);
      db.update(youtubeJobs)
        .set({
          ...reset,
          state: "queued",
          workerId: null,
          attempts,
          nextAt: Math.round(t + backoff(attempts)),
        })
        .where(eq(youtubeJobs.id, j.id))
        .run();
      deps.metrics.youtubeJobs.inc({ backend: "ytdlp_remote", outcome: outcomeOf(code) });
      return { ok: true };
    }
    db.update(youtubeJobs)
      .set({ ...reset, state: "failed", attempts })
      .where(eq(youtubeJobs.id, j.id))
      .run();
    deps.metrics.youtubeJobs.inc({ backend: "ytdlp_remote", outcome: outcomeOf(code) });
    if (j.episodeId) hooks.nudge(j.episodeId);
    return { ok: true };
  }

  return {
    create,
    list,
    rename,
    revoke,
    rotate,
    authenticate,
    rateLimit,
    touch,
    anyOnline,
    anyWorker,
    sweep,
    claim,
    heartbeat,
    uploadStatus,
    putChunk,
    complete,
    fail,
    hello: (w: Worker, info: { version?: string; ytdlpVersion?: string }) => touch(w, info),
    limits: () => ({
      chunkBytes: cfg.uploadChunkBytes,
      leaseSeconds: cfg.leaseSeconds,
      claimWaitSeconds: cfg.claimWaitSeconds,
      heartbeatSeconds: 60,
    }),
    /** Counts for the metrics and the admin view. */
    stats(): { online: number; stale: number; revoked: number; lastSeenSeconds: number | null } {
      const t = now();
      const all = db.select().from(fetchWorkers).all();
      const live = all.filter((w) => w.revokedAt === null);
      const online = live.filter(
        (w) => w.lastSeenAt !== null && t - w.lastSeenAt < WORKER_ONLINE_MS,
      );
      const seen = live.map((w) => w.lastSeenAt).filter((x): x is number => x !== null);
      return {
        online: online.length,
        stale: live.length - online.length,
        revoked: all.length - live.length,
        lastSeenSeconds: seen.length
          ? Math.max(0, Math.round((t - Math.max(...seen)) / 1000))
          : null,
      };
    },
    partPath,
    isVideoId: isYoutubeVideoId,
    /** Test seam. */
    uploadsPending: () => writing.size + finishing.size,
    /** Rows of a source's options, for the claim (exported for the service). */
    sourceOptions(episodeId: string) {
      return db
        .select({
          videoId: youtubeVideos.videoId,
          durationMs: youtubeVideos.durationMs,
          audioOnly: youtubeSources.audioOnly,
          maxMinutes: youtubeSources.maxMinutes,
          keepVideo: podcasts.keepVideo,
        })
        .from(youtubeVideos)
        .innerJoin(youtubeSources, eq(youtubeSources.itemId, youtubeVideos.itemId))
        .innerJoin(podcasts, eq(podcasts.itemId, youtubeVideos.itemId))
        .where(eq(youtubeVideos.episodeId, episodeId))
        .get();
    },
  };
}

export type FetchWorkers = ReturnType<typeof createWorkers>;
