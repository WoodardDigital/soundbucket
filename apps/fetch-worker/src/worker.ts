/**
 * The fetch loop. Outbound only: it polls the server, runs yt-dlp locally and uploads the result in
 * chunks (each under the server's limit, which is under Cloudflare's 100 MB). It holds no storage or
 * database credentials, and everything it knows about a job is the payload it claimed.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, type Client, type Job } from "./api.js";
import type { Config } from "./config.js";
import type { Logger } from "./log.js";
import {
  audioJobArgs,
  classify,
  commonArgs,
  JobRefused,
  listJobArgs,
  META_FILE,
  parseUploadedAt,
  type Runner,
} from "./ytdlp.js";

export interface WorkerDeps {
  cfg: Config;
  client: Client;
  runner: Runner;
  log: Logger;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Heartbeat period; the server's hello says 60 s. */
  heartbeatMs?: number;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });

const LIST_TIMEOUT_MS = 3 * 60_000;
const AUDIO_TIMEOUT_MS = 2 * 3_600_000;

export function createWorker(deps: WorkerDeps) {
  const { cfg, client, runner, log } = deps;
  const sleep = deps.sleep ?? defaultSleep;
  let chunkBytes = 8 * 1024 * 1024;
  let heartbeatMs = deps.heartbeatMs ?? 60_000;
  const jobsDir = join(cfg.stateDir, "jobs");

  async function ytdlpBin(): Promise<string> {
    return cfg.ytdlpPath;
  }

  async function runYtdlp(
    args: string[],
    dir: string,
    o: { timeoutMs: number; maxStdout: number; signal?: AbortSignal },
  ) {
    // Cookies live in the job's private directory for the run only, and are deleted with it.
    let cookies: string[] = [];
    if (cfg.cookiesFile) {
      const path = join(dir, "cookies.txt");
      await copyFile(cfg.cookiesFile, path);
      await chmod(path, 0o600);
      cookies = ["--cookies", path];
    }
    return runner({
      bin: await ytdlpBin(),
      args: [...commonArgs(cfg), ...cookies, ...args],
      dir,
      timeoutMs: o.timeoutMs,
      maxStdoutBytes: o.maxStdout,
      signal: o.signal,
    });
  }

  /** Heartbeat until stopped; a lost lease aborts `signal` so the work stops and is thrown away. */
  function keepLease(job: Job, ac: AbortController): () => void {
    const timer = setInterval(() => {
      client.heartbeat(job.jobId, job.leaseId).catch((e) => {
        if (e instanceof ApiError && (e.status === 409 || e.status === 404 || e.status === 401)) {
          log("warn", "lease lost; abandoning the job", { code: e.code });
          ac.abort();
        }
      });
    }, heartbeatMs);
    return () => clearInterval(timer);
  }

  async function report(job: Job, f: { code: string; retryable: boolean; detail?: string }) {
    try {
      await client.fail(job.jobId, { leaseId: job.leaseId, ...f, detail: f.detail?.slice(0, 200) });
    } catch (e) {
      log("warn", "could not report a failure", { status: e instanceof ApiError ? e.status : 0 });
    }
  }

  async function sha256File(path: string): Promise<string> {
    const h = createHash("sha256");
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(1024 * 1024);
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        h.update(buf.subarray(0, bytesRead));
      }
    } finally {
      await fh.close();
    }
    return h.digest("hex");
  }

  /** Upload from wherever the server says it stands (a restart resumes), in chunks. */
  async function upload(job: Job, path: string, size: number, signal: AbortSignal): Promise<void> {
    let offset = (await client.uploadStatus(job.jobId, job.leaseId, signal)).receivedBytes;
    const fh = await open(path, "r");
    try {
      while (offset < size) {
        const len = Math.min(chunkBytes, size - offset);
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await fh.read(buf, 0, len, offset);
        if (bytesRead !== len) throw new Error("upload file changed while reading");
        try {
          offset = (await client.putChunk(job.jobId, job.leaseId, offset, buf, signal))
            .receivedBytes;
        } catch (e) {
          // The server knows where it stands: take its word and carry on from there.
          const want = e instanceof ApiError ? e.body.expectedOffset : undefined;
          if (e instanceof ApiError && e.code === "bad_offset" && typeof want === "number") {
            offset = want;
            continue;
          }
          throw e;
        }
      }
    } finally {
      await fh.close();
    }
  }

  async function audio(job: Job, dir: string, signal: AbortSignal): Promise<void> {
    const args = audioJobArgs(
      {
        videoId: job.videoId,
        options: job.options ?? { audioOnly: true, maxBytes: 0, maxSeconds: null },
      },
      dir,
    );
    const res = await runYtdlp(args, dir, {
      timeoutMs: AUDIO_TIMEOUT_MS,
      maxStdout: 64 * 1024,
      signal,
    });
    if (res.aborted) return;
    if (res.code !== 0) {
      const f = classify(res.stderr, { timedOut: res.timedOut });
      log("warn", "yt-dlp failed", { code: f.code });
      await report(job, f);
      return;
    }
    const files = (await readdir(dir)).filter(
      (n) => n.startsWith(`${job.videoId}.`) && !/\.(part|ytdl|tmp|txt)$/i.test(n),
    );
    const name = files[0];
    if (!name) {
      await report(job, {
        code: job.options?.maxSeconds ? "too_long" : "no_audio",
        retryable: false,
      });
      return;
    }
    const path = join(dir, name);
    const size = (await stat(path)).size;
    const sha = await sha256File(path);
    const meta = await readFile(join(dir, META_FILE), "utf8").catch(() => "");
    await upload(job, path, size, signal);
    try {
      await client.complete(
        job.jobId,
        { leaseId: job.leaseId, sha256: sha, size, uploadedAt: parseUploadedAt(meta) ?? undefined },
        signal,
      );
      log("info", "job done", { kind: "audio", bytes: size });
    } catch (e) {
      // The server verified the file and said no (or lost the lease): nothing more to do here.
      log("warn", "server did not accept the file", {
        status: e instanceof ApiError ? e.status : 0,
        code: e instanceof ApiError ? e.code : "error",
      });
    }
  }

  async function list(job: Job, dir: string, signal: AbortSignal): Promise<void> {
    if (!job.source) throw new JobRefused("no source");
    const res = await runYtdlp(listJobArgs(job.source), dir, {
      timeoutMs: LIST_TIMEOUT_MS,
      maxStdout: 2 * 1024 * 1024 - 1024,
      signal,
    });
    if (res.aborted) return;
    if (res.code !== 0) {
      const f = classify(res.stderr, { timedOut: res.timedOut });
      await report(job, { ...f, code: f.code === "extractor_broken" ? "list_failed" : f.code });
      return;
    }
    await client.complete(job.jobId, { leaseId: job.leaseId, stdout: res.stdout }, signal);
    log("info", "job done", { kind: "list" });
  }

  /** One claimed job, start to finish. Never throws. */
  async function handle(job: Job): Promise<void> {
    const dir = join(jobsDir, randomUUID());
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const ac = new AbortController();
    const stop = keepLease(job, ac);
    try {
      if (job.kind === "audio") await audio(job, dir, ac.signal);
      else await list(job, dir, ac.signal);
    } catch (e) {
      if (e instanceof JobRefused) {
        log("warn", "refused a job", { reason: e.message });
        await report(job, { code: "list_failed", retryable: false, detail: e.message });
      } else if (e instanceof ApiError && (e.status === 409 || e.status === 404)) {
        log("warn", "job no longer ours", { code: e.code });
      } else {
        log("warn", "job failed", { error: (e as Error).name });
        await report(job, { code: "network", retryable: true });
      }
    } finally {
      stop();
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** One lane: claim, handle, repeat. `kinds` keeps a long download from starving resolves. */
  async function lane(kinds: ("audio" | "list")[], signal: AbortSignal): Promise<void> {
    let backoff = 2_000;
    while (!signal.aborted) {
      try {
        const { job, retryAfterSec } = await client.claim(kinds, signal);
        backoff = 2_000;
        if (job) await handle(job);
        else await sleep((retryAfterSec ?? 3) * 1000, signal);
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof ApiError && (e.status === 401 || e.status === 426)) {
          log("error", "the server refused this worker; stopping", {
            status: e.status,
            code: e.code,
          });
          throw e;
        }
        log("warn", "claim failed; backing off", { status: e instanceof ApiError ? e.status : 0 });
        await sleep(backoff + Math.random() * 500, signal);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  return {
    /** Greet the server and learn its limits. */
    async hello(ytdlpVersion?: string, signal?: AbortSignal) {
      const h = await client.hello(
        { version: "1.0.0", ytdlpVersion, platform: process.platform },
        signal,
      );
      chunkBytes = Math.max(64 * 1024, Math.min(h.limits.chunkBytes, 95 * 1024 * 1024));
      if (deps.heartbeatMs === undefined) {
        heartbeatMs = Math.max(
          5_000,
          Math.min(h.limits.heartbeatSeconds * 1000, (h.limits.leaseSeconds * 1000) / 3),
        );
      }
      return h;
    },
    handle,
    lane,
    /** Remove what a crash left behind. */
    async cleanStart() {
      await rm(jobsDir, { recursive: true, force: true });
      await mkdir(jobsDir, { recursive: true, mode: 0o700 });
    },
    run(signal: AbortSignal): Promise<void[]> {
      return Promise.all([lane(["audio"], signal), lane(["list"], signal)]);
    },
    chunkSize: () => chunkBytes,
  };
}
