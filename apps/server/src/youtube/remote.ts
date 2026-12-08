/**
 * The `ytdlp_remote` backend (YOUTUBE-ADSKIP-SPEC 9.5b): the work is queued as `youtube_jobs` rows and
 * a worker (see `workers.ts`) claims, runs yt-dlp on its own connection and uploads or answers. This
 * module only creates jobs and reads their outcome; it never touches the network itself.
 *
 * - Listing and resolving (`kind: list`): a job is queued and awaited (a member is waiting on resolve).
 *   The worker returns the raw yt-dlp output; the server parses it with the same parser as the local
 *   backend, so the worker's answer is sanitised like any other input.
 * - Audio: the job is keyed on the episode. `acquireAudio` answers `pending` while a worker has it; the
 *   worker's upload ends in `preserve.finishUploaded`, not here. A failure the worker reported (or a
 *   lease that ran out for good) is raised once, from here, into the usual `acquire` failure handling.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { youtubeJobs } from "../db/schema.js";
import {
  type AcquireJob,
  type AcquireResult,
  type BackendStatus,
  type ResolvedSource,
  type VideoMeta,
  type YoutubeBackend,
  YoutubeBackendError,
  type YoutubeErrorCode,
} from "./backend.js";
import type { ParsedYoutubeInput, YoutubeKind } from "./input.js";
import type { ListPayload } from "./workers.js";
import { parseListing, parseResolveOutput } from "./ytdlp.js";

const POLL_MS = 500;
/** An episode waiting on a worker is looked at again this often (cheap: database only). */
const PENDING_RECHECK_MS = 30_000;

export interface RemoteDeps {
  db: Db;
  now: () => number;
  anyWorkerOnline: () => boolean;
  anyWorker: () => boolean;
  /** How long a resolve or listing waits for a worker (ms). */
  listWaitMs: number;
  sleep?: (ms: number) => Promise<void>;
}

const CODES = new Set<string>([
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

export function createRemoteBackend(deps: RemoteDeps): YoutubeBackend {
  const { db, now } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  async function runList(payload: ListPayload): Promise<string> {
    if (!deps.anyWorkerOnline()) {
      throw new YoutubeBackendError("worker_offline", "no fetch worker is online");
    }
    const t = now();
    const id = randomUUID();
    db.insert(youtubeJobs)
      .values({
        id,
        kind: "list",
        backend: "ytdlp_remote",
        state: "queued",
        nextAt: t,
        payload: JSON.stringify(payload),
        createdAt: t,
        updatedAt: t,
      })
      .run();
    const deadline = t + deps.listWaitMs;
    for (;;) {
      const j = db.select().from(youtubeJobs).where(eq(youtubeJobs.id, id)).get();
      if (!j) throw new YoutubeBackendError("network", "the job vanished");
      if (j.state === "done") {
        db.delete(youtubeJobs).where(eq(youtubeJobs.id, id)).run();
        try {
          return (JSON.parse(j.result ?? "{}") as { stdout?: string }).stdout ?? "";
        } catch {
          throw new YoutubeBackendError("list_failed", "unreadable result");
        }
      }
      if (j.state === "failed" || j.state === "cancelled") {
        db.delete(youtubeJobs).where(eq(youtubeJobs.id, id)).run();
        const code = CODES.has(j.errorCode ?? "")
          ? (j.errorCode as YoutubeErrorCode)
          : j.errorCode === "lease_expired"
            ? "timeout"
            : "list_failed";
        throw new YoutubeBackendError(code, "the worker could not list it");
      }
      if (now() >= deadline) {
        // Nobody took it, or it took too long: withdraw it so a late worker does not run it.
        db.update(youtubeJobs)
          .set({ state: "cancelled", updatedAt: now() })
          .where(and(eq(youtubeJobs.id, id), eq(youtubeJobs.state, "queued")))
          .run();
        throw new YoutubeBackendError("worker_offline", "no worker answered in time");
      }
      await sleep(POLL_MS);
    }
  }

  return {
    id: "ytdlp_remote",

    async resolveSource(input: ParsedYoutubeInput): Promise<ResolvedSource> {
      const payload: ListPayload =
        input.kind === "handle"
          ? { mode: "resolve", kind: "handle", handle: input.handle }
          : { mode: "resolve", kind: input.kind, id: input.id };
      return parseResolveOutput(input, await runList(payload));
    },

    async listVideos(src: { kind: YoutubeKind; id: string }, opts: { limit: number }) {
      const stdout = await runList({ mode: "list", kind: src.kind, id: src.id, limit: opts.limit });
      const out: VideoMeta[] = parseListing(stdout);
      return out;
    },

    async acquireAudio(job: AcquireJob): Promise<AcquireResult> {
      if (!job.episodeId) throw new YoutubeBackendError("misconfigured", "no episode");
      const t = now();
      const rows = db
        .select()
        .from(youtubeJobs)
        .where(
          and(
            eq(youtubeJobs.episodeId, job.episodeId),
            eq(youtubeJobs.kind, "audio"),
            eq(youtubeJobs.backend, "ytdlp_remote"),
            inArray(youtubeJobs.state, ["queued", "leased", "uploading", "failed"]),
          ),
        )
        .orderBy(desc(youtubeJobs.createdAt))
        .all();
      // A failure the worker (or the lease sweep) reported and nobody has raised yet. Rows made by the
      // service's own bookkeeping have no worker and are not reports.
      const reported = rows.find((r) => r.state === "failed" && r.workerId !== null);
      if (reported) {
        db.update(youtubeJobs)
          .set({ state: "cancelled", updatedAt: t })
          .where(eq(youtubeJobs.id, reported.id))
          .run();
        const code = CODES.has(reported.errorCode ?? "")
          ? (reported.errorCode as YoutubeErrorCode)
          : "timeout";
        throw new YoutubeBackendError(code, "the fetch worker reported it");
      }
      const active = rows.find((r) => r.state !== "failed");
      if (active) {
        const next = active.state === "queued" ? active.nextAt : t;
        return { kind: "pending", retryAt: Math.max(next, t) + PENDING_RECHECK_MS };
      }
      db.insert(youtubeJobs)
        .values({
          id: randomUUID(),
          kind: "audio",
          episodeId: job.episodeId,
          videoId: job.videoId,
          backend: "ytdlp_remote",
          state: "queued",
          nextAt: t,
          createdAt: t,
          updatedAt: t,
        })
        .run();
      return { kind: "pending", retryAt: t + PENDING_RECHECK_MS };
    },

    async status(): Promise<BackendStatus> {
      if (!deps.anyWorker()) {
        return {
          id: "ytdlp_remote",
          available: false,
          reason: "No fetch worker is set up yet. Create one under Workers.",
          version: null,
        };
      }
      const online = deps.anyWorkerOnline();
      return {
        id: "ytdlp_remote",
        available: online,
        reason: online ? null : "No fetch worker has been seen recently.",
        version: null,
      };
    },
  };
}

export const countQueued = (db: Db): number =>
  db
    .select({ n: sql<number>`count(*)` })
    .from(youtubeJobs)
    .where(and(eq(youtubeJobs.backend, "ytdlp_remote"), eq(youtubeJobs.state, "queued")))
    .get()?.n ?? 0;
