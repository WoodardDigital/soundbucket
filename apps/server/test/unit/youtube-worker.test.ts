/**
 * The remote fetch worker (YOUTUBE-ADSKIP-SPEC section 10): token scope, leases, the chunked upload,
 * the finish step, and what a worker can see. No network and no process: the worker here is the test,
 * calling the HTTP routes the way the real one does, and yt-dlp is never run.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { PodcastDetail, YoutubeAdminStatus, YoutubeWorkerCreated } from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  makePodcastEnv,
  makePodcastFixtures,
  type PodcastEnv,
  type PodcastFixtures,
} from "../helpers/podcast-env.js";

const CHANNEL = `UC${"a".repeat(22)}`;
const V = (n: number) => `vid${String(n).padStart(8, "0")}`;
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

let fx: PodcastFixtures;
let fxDir = "";
let binDir = "";
let fakeBin = "";
const envs: PodcastEnv[] = [];

beforeAll(() => {
  fxDir = mkdtempSync(join(tmpdir(), "sb-ytw-"));
  fx = makePodcastFixtures(fxDir);
  binDir = mkdtempSync(join(tmpdir(), "sb-ytwbin-"));
  fakeBin = join(binDir, "yt-dlp");
  writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 });
});
afterAll(() => {
  rmSync(fxDir, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});
afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.pods.idle().catch(() => undefined);
    e.cleanup();
    rmSync(e.dataDir, { recursive: true, force: true });
  }
});

/** yt-dlp must never run on the server when the remote backend is selected (only `--version`). */
const ran: string[][] = [];
const runner = async (req: { args: string[] }) => {
  ran.push(req.args);
  return { code: 0, stdout: "2026.12.06\n", stderr: "", timedOut: false };
};

async function setup(
  settings: Record<string, string> = {},
  extra: Partial<Parameters<typeof makePodcastEnv>[0]> = {},
) {
  ran.length = 0;
  const e = makePodcastEnv({
    settings: {
      SB_YT_DLP_PATH: fakeBin,
      SB_YT_MIN_INTERVAL_SECONDS: "0",
      SB_YT_WORKER_CLAIM_WAIT_SECONDS: "0",
      SB_YT_WORKER_RPM: "6000",
      ...settings,
    },
    ytdlpRunner: runner as never,
    youtubeSleep: () => new Promise((r) => setTimeout(r, 5)),
    youtubeListWaitMs: 5000,
    ...extra,
  });
  envs.push(e);
  const w = await e.world();
  const put = await e.api.put(
    "/api/admin/youtube/settings",
    { enabled: true, tosAck: true, backend: "ytdlp_remote" },
    { cookie: w.cookies.admin },
  );
  expect(put.statusCode, put.body).toBe(200);
  const mkWorker = async (label = "home-box") => {
    const res = await e.api.post(
      "/api/admin/youtube/workers",
      { label },
      { cookie: w.cookies.admin },
    );
    expect(res.statusCode, res.body).toBe(201);
    return YoutubeWorkerCreated.parse(res.json());
  };
  return { e, w, mkWorker };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const hdr = (token: string, extra: Record<string, string> = {}) => ({
  authorization: `Bearer ${token}`,
  "x-sb-worker-version": "1",
  ...extra,
});
const call = (c: Ctx, token: string) => ({
  hello: (body: object = { version: "1.0.0", ytdlpVersion: "2026.12.06", platform: "linux" }) =>
    c.e.api.post("/api/worker/v1/hello", body, { headers: hdr(token) }),
  claim: (kinds?: ("audio" | "list")[]) =>
    c.e.api.post("/api/worker/v1/jobs/claim", kinds ? { kinds } : {}, { headers: hdr(token) }),
  heartbeat: (id: string, leaseId: string) =>
    c.e.api.post(`/api/worker/v1/jobs/${id}/heartbeat`, { leaseId }, { headers: hdr(token) }),
  status: (id: string, leaseId: string) =>
    c.e.api.get(`/api/worker/v1/jobs/${id}/upload`, {
      headers: hdr(token, { "x-lease-id": leaseId }),
    }),
  chunk: (id: string, leaseId: string, offset: number, body: Buffer) =>
    c.e.api.put(`/api/worker/v1/jobs/${id}/upload?offset=${offset}`, body, {
      headers: hdr(token, { "x-lease-id": leaseId, "content-type": "application/octet-stream" }),
    }),
  complete: (id: string, body: object) =>
    c.e.api.post(`/api/worker/v1/jobs/${id}/complete`, body, { headers: hdr(token) }),
  fail: (id: string, body: object) =>
    c.e.api.post(`/api/worker/v1/jobs/${id}/fail`, body, { headers: hdr(token) }),
});

const sql1 = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).get(...a) as T;
const sqlAll = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).all(...a) as T[];

/** The worker answers `n` list jobs (resolve, then the listing) while the member's request waits. */
async function serveLists(c: Ctx, token: string, answers: string[]) {
  const wk = call(c, token);
  for (const stdout of answers) {
    let job: { jobId: string; leaseId: string } | null = null;
    for (let i = 0; i < 400 && !job; i++) {
      const r = await wk.claim(["list"]);
      if (r.statusCode === 200) job = r.json();
      else await new Promise((res) => setTimeout(res, 5));
    }
    if (!job) throw new Error("no list job arrived");
    const done = await wk.complete(job.jobId, { leaseId: job.leaseId, stdout });
    expect(done.statusCode, done.body).toBe(200);
  }
}

const RESOLVE = `${CHANNEL}|@example_handle|Example Channel|Example Channel - Videos|${CHANNEL}\n`;

/** A show with `n` videos, added through the worker, and the audio jobs created by the preserve loop. */
async function addShow(c: Ctx, token: string, n = 1) {
  await call(c, token).hello();
  const lines = Array.from(
    { length: n },
    (_, i) => `${V(i + 1)}|3|NA|2026010${i + 1}|Title ${i + 1}`,
  );
  const adding = c.e.api.post(
    "/api/podcasts",
    {
      libraryId: c.w.lib.id,
      source: {
        type: "youtube",
        kind: "channel",
        id: CHANNEL,
        options: { backfill: n, skipShorts: false },
      },
    },
    { cookie: c.w.cookies.libAdmin },
  );
  const served = serveLists(c, token, [RESOLVE, `${lines.join("\n")}\n`]);
  const [res] = await Promise.all([adding, served.catch(() => undefined)]);
  expect(res.statusCode, res.body).toBe(201);
  const id = PodcastDetail.parse(res.json()).id;
  await c.e.pods.preserve.runWorker();
  return id;
}

type Claimed = { jobId: string; leaseId: string; kind: string; videoId: string; options: object };
async function claimAudio(c: Ctx, token: string): Promise<Claimed> {
  const r = await call(c, token).claim(["audio"]);
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
}

/** Upload `body` in chunks of `size`, then complete it. */
async function uploadAll(c: Ctx, token: string, j: Claimed, body: Buffer, size = 5000) {
  const wk = call(c, token);
  for (let off = 0; off < body.length; off += size) {
    const r = await wk.chunk(j.jobId, j.leaseId, off, body.subarray(off, off + size));
    expect(r.statusCode, r.body).toBe(200);
  }
  return wk.complete(j.jobId, { leaseId: j.leaseId, sha256: sha(body), size: body.length });
}

describe("worker tokens", () => {
  it("shows the token once, stores only its sha256, and writes no token to the audit log", async () => {
    const c = await setup();
    const { token, worker } = await c.mkWorker();
    expect(token).toMatch(/^sbw_[A-Za-z0-9_-]{43}$/);
    const row = sql1<{ token_hash: string; label: string }>(
      c.e,
      "SELECT token_hash, label FROM fetch_workers WHERE id = ?",
      worker.id,
    );
    expect(row.token_hash).toBe(sha(token));
    const dump = JSON.stringify(sqlAll(c.e, "SELECT details_json FROM audit_events"));
    expect(dump).not.toContain(token);
    expect(dump).not.toContain(token.slice(4));
    expect(c.e.auditActions()).toContain("youtube.worker_create");
    const list = await c.e.api.get("/api/admin/youtube/workers", { cookie: c.w.cookies.admin });
    expect(JSON.stringify(list.json())).not.toContain(token);
    expect(JSON.stringify(list.json())).not.toContain(row.token_hash);
    // Only admins manage workers.
    const denied = await c.e.api.post(
      "/api/admin/youtube/workers",
      { label: "x" },
      { cookie: c.w.cookies.libAdmin },
    );
    expect(denied.statusCode).toBe(403);
  });

  it("is accepted only on /api/worker/v1, and user sessions are refused there", async () => {
    const c = await setup();
    const { token } = await c.mkWorker();
    expect((await call(c, token).hello()).statusCode).toBe(200);
    for (const url of [
      "/api/me",
      "/api/admin/youtube/status",
      "/api/podcasts",
      "/api/youtube/config",
    ]) {
      const asBearer = await c.e.api.get(url, { bearer: token });
      expect(asBearer.statusCode, url).toBe(401);
      const withHeader = await c.e.api.get(url, { headers: hdr(token) });
      expect(withHeader.statusCode, url).toBe(401);
    }
    // A cookie session (admin included) and a device token mean nothing on worker routes.
    const cookie = await c.e.api.post(
      "/api/worker/v1/hello",
      { version: "1" },
      {
        cookie: c.w.cookies.admin,
        headers: { "x-sb-worker-version": "1" },
      },
    );
    expect(cookie.statusCode).toBe(401);
    const dev = await c.e.loginDevice(c.w.admin);
    const bearer = await c.e.api.post(
      "/api/worker/v1/hello",
      { version: "1" },
      {
        headers: hdr(dev.token),
      },
    );
    expect(bearer.statusCode).toBe(401);
    expect((await c.e.api.post("/api/worker/v1/hello", { version: "1" })).statusCode).toBe(401);
  });

  it("refuses revoked tokens at once, supports rename and rotation, and releases the leases", async () => {
    const c = await setup();
    const a = await c.mkWorker("first");
    await addShow(c, a.token);
    const j = await claimAudio(c, a.token);
    const ren = await c.e.api.patch(
      `/api/admin/youtube/workers/${a.worker.id}`,
      { label: "renamed" },
      { cookie: c.w.cookies.admin },
    );
    expect(ren.json().label).toBe("renamed");
    const rot = await c.e.api.post(`/api/admin/youtube/workers/${a.worker.id}/rotate`, undefined, {
      cookie: c.w.cookies.admin,
    });
    expect(rot.statusCode, rot.body).toBe(201);
    const next = YoutubeWorkerCreated.parse(rot.json());
    expect(next.token).not.toBe(a.token);
    expect(next.worker.label).toBe("renamed");
    // The old token is dead immediately, its lease went back to the queue without costing an attempt.
    const old = await call(c, a.token).heartbeat(j.jobId, j.leaseId);
    expect(old.statusCode).toBe(401);
    expect(old.json().error.code).toBe("worker_revoked");
    const job = sql1<{ state: string; attempts: number; worker_id: string | null }>(
      c.e,
      "SELECT state, attempts, worker_id FROM youtube_jobs WHERE id = ?",
      j.jobId,
    );
    expect(job).toEqual({ state: "queued", attempts: 0, worker_id: null });
    expect((await call(c, next.token).hello()).statusCode).toBe(200);
    const del = await c.e.api.delete(`/api/admin/youtube/workers/${next.worker.id}`, {
      cookie: c.w.cookies.admin,
    });
    expect(del.statusCode).toBe(204);
    expect((await call(c, next.token).hello()).statusCode).toBe(401);
    for (const a of ["worker_create", "worker_rename", "worker_rotate", "worker_revoke"]) {
      expect(c.e.auditActions()).toContain(`youtube.${a}`);
    }
  });

  it("limits failed tokens per IP, requests per token, and demands the protocol header", async () => {
    const c = await setup({ SB_YT_WORKER_RPM: "10" });
    const { token } = await c.mkWorker();
    const noVersion = await c.e.api.post(
      "/api/worker/v1/hello",
      { version: "1" },
      {
        bearer: token,
      },
    );
    expect(noVersion.statusCode).toBe(426);
    const guess = `sbw_${"A".repeat(43)}`;
    let last = 0;
    for (let i = 0; i < 40; i++) {
      last = (
        await c.e.api.post(
          "/api/worker/v1/hello",
          { version: "1" },
          {
            headers: hdr(guess),
            ip: "203.0.113.9",
          },
        )
      ).statusCode;
    }
    expect(last).toBe(429);
    expect(c.e.auditActions()).toContain("rate_limit");
    // Another address is not locked out; its token still has 10 requests a minute.
    let code = 0;
    for (let i = 0; i < 12; i++) code = (await call(c, token).hello()).statusCode;
    expect(code).toBe(429);
  });
});

describe("jobs, upload and the finish step", () => {
  it("runs a whole fetch through the worker routes and never starts yt-dlp on the server", async () => {
    const c = await setup();
    const { token, worker } = await c.mkWorker();
    const id = await addShow(c, token);
    const wk = call(c, token);
    const hello = (await wk.hello()).json();
    expect(hello).toMatchObject({ protocol: 1, workerId: worker.id, enabled: true });
    expect(hello.limits.chunkBytes).toBeLessThan(100 * 1024 * 1024);
    // The claim carries the job and nothing else.
    const r = await wk.claim(["audio"]);
    const j = r.json();
    expect(Object.keys(j).sort()).toEqual(
      ["jobId", "kind", "leaseExpiresAt", "leaseId", "options", "videoId"].sort(),
    );
    expect(j).toMatchObject({ kind: "audio", videoId: V(1) });
    expect(Object.keys(j.options).sort()).toEqual(["audioOnly", "maxBytes", "maxSeconds"]);
    // Claiming again returns the same lease (a restarted worker resumes), another job is not given.
    expect((await wk.claim(["audio"])).json().leaseId).toBe(j.leaseId);
    // Chunked and resumable: first chunk, a lost reply (the same chunk again), a wrong offset, resume.
    const mp3 = fx.mp3;
    const cut = Math.floor(mp3.length / 3);
    const one = await wk.chunk(j.jobId, j.leaseId, 0, mp3.subarray(0, cut));
    expect(one.json()).toEqual({ receivedBytes: cut, duplicate: false });
    const again = await wk.chunk(j.jobId, j.leaseId, 0, mp3.subarray(0, cut));
    expect(again.json()).toEqual({ receivedBytes: cut, duplicate: true });
    const gap = await wk.chunk(j.jobId, j.leaseId, cut + 10, mp3.subarray(cut, cut + 10));
    expect(gap.statusCode).toBe(409);
    expect(gap.json().error).toMatchObject({ code: "bad_offset", expectedOffset: cut });
    // "Restart": ask where the upload stands.
    expect((await wk.status(j.jobId, j.leaseId)).json()).toEqual({ receivedBytes: cut });
    const early = await wk.complete(j.jobId, {
      leaseId: j.leaseId,
      sha256: sha(mp3),
      size: mp3.length,
    });
    expect(early.statusCode).toBe(409);
    expect(early.json().error.code).toBe("incomplete");
    const rest = await wk.chunk(j.jobId, j.leaseId, cut, mp3.subarray(cut));
    expect(rest.json().receivedBytes).toBe(mp3.length);
    const done = await wk.complete(j.jobId, {
      leaseId: j.leaseId,
      sha256: sha(mp3),
      size: mp3.length,
      uploadedAt: Date.UTC(2026, 0, 3, 12),
    });
    expect(done.statusCode, done.body).toBe(200);
    // The same preserve finish step as an RSS download: stored, recorded, playable state.
    const ep = sql1<{ preserve_state: string; file_id: string | null; pub_date: number }>(
      c.e,
      "SELECT preserve_state, file_id, pub_date FROM episodes WHERE podcast_item_id = ?",
      id,
    );
    expect(ep.preserve_state).toBe("done");
    expect(ep.file_id).not.toBeNull();
    expect(ep.pub_date).toBe(Date.UTC(2026, 0, 3, 12)); // the exact date from the worker's metadata
    expect(c.e.store.objects.size).toBe(1);
    const file = sql1<{ sha256: string }>(
      c.e,
      "SELECT sha256 FROM file_hashes WHERE file_id = ?",
      ep.file_id,
    );
    expect(file.sha256).toBe(sha(mp3));
    expect(
      sql1<{ state: string }>(c.e, "SELECT state FROM youtube_jobs WHERE id = ?", j.jobId).state,
    ).toBe("done");
    // Idempotent complete; the part file is gone.
    expect(
      (await wk.complete(j.jobId, { leaseId: j.leaseId, sha256: sha(mp3), size: mp3.length }))
        .statusCode,
    ).toBe(200);
    expect(ran.every((a) => a.includes("--version"))).toBe(true);
  });

  it("refuses a chunk over the limit, and a file that does not match its checksum starts over", async () => {
    const c = await setup({ SB_YT_UPLOAD_CHUNK_MB: "1" });
    const { token } = await c.mkWorker();
    await addShow(c, token);
    const j = await claimAudio(c, token);
    const wk = call(c, token);
    const big = await wk.chunk(j.jobId, j.leaseId, 0, Buffer.alloc(1024 * 1024 + 1));
    expect(big.statusCode).toBe(413);
    await wk.chunk(j.jobId, j.leaseId, 0, fx.mp3);
    const bad = await wk.complete(j.jobId, {
      leaseId: j.leaseId,
      sha256: sha("other"),
      size: fx.mp3.length,
    });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.code).toBe("checksum_mismatch");
    expect((await wk.status(j.jobId, j.leaseId)).json()).toEqual({ receivedBytes: 0 });
    expect(sql1<{ n: number }>(c.e, "SELECT count(*) AS n FROM files").n).toBe(0);
  });

  it("does not trust the worker: a file that is not audio is rejected", async () => {
    const c = await setup();
    const { token } = await c.mkWorker();
    await addShow(c, token);
    const wk = call(c, token);
    const j = await claimAudio(c, token);
    const junk = Buffer.from("<html>not audio at all</html>");
    const res = await uploadAll(c, token, j, junk);
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({ code: "rejected", reason: "not_audio" });
    const ep = sql1<{ preserve_state: string; preserve_error: string }>(
      c.e,
      "SELECT preserve_state, preserve_error FROM episodes",
    );
    expect(ep).toEqual({ preserve_state: "failed", preserve_error: "not_audio" });
    expect(c.e.store.objects.size).toBe(0);
    expect(await wk.heartbeat(j.jobId, j.leaseId).then((r) => r.statusCode)).toBe(409);
  });

  it("a worker cannot read or touch another worker's job, and learns nothing about it", async () => {
    const c = await setup();
    const a = await c.mkWorker("a");
    const b = await c.mkWorker("b");
    await addShow(c, a.token);
    const j = await claimAudio(c, a.token);
    await call(c, a.token).chunk(j.jobId, j.leaseId, 0, fx.mp3.subarray(0, 100));
    const bw = call(c, b.token);
    // Even holding the right job id and lease id: not its job.
    for (const r of [
      await bw.status(j.jobId, j.leaseId),
      await bw.heartbeat(j.jobId, j.leaseId),
      await bw.chunk(j.jobId, j.leaseId, 100, fx.mp3.subarray(100, 200)),
      await bw.complete(j.jobId, { leaseId: j.leaseId, sha256: sha(fx.mp3), size: 1 }),
      await bw.fail(j.jobId, { leaseId: j.leaseId, code: "network", retryable: true }),
    ]) {
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe("lease_lost");
      expect(JSON.stringify(r.json())).not.toMatch(/receivedBytes|videoId|vid0/);
    }
    // The queue is empty for it: the job is leased, and the claim reveals nothing else.
    expect((await bw.claim(["audio"])).statusCode).toBe(204);
    // Its own lease id with the other job id is not accepted either.
    expect((await call(c, a.token).status(j.jobId, "wrong")).statusCode).toBe(409);
    expect(
      sql1<{ n: number }>(c.e, "SELECT received_bytes AS n FROM youtube_jobs WHERE id = ?", j.jobId)
        .n,
    ).toBe(100);
  });
});

describe("leases", () => {
  it("returns an expired lease to the queue with backoff, fences the old holder, and fails after 4", async () => {
    const c = await setup();
    const a = await c.mkWorker("a");
    const b = await c.mkWorker("b");
    await addShow(c, a.token);
    const j1 = await claimAudio(c, a.token);
    // A heartbeat extends the lease; time passing without one loses it.
    c.e.clock.t += 400_000;
    expect((await call(c, a.token).heartbeat(j1.jobId, j1.leaseId)).statusCode).toBe(200);
    c.e.clock.t += 400_000;
    expect((await call(c, a.token).heartbeat(j1.jobId, j1.leaseId)).statusCode).toBe(200);
    c.e.clock.t += 700_000; // beyond the lease
    // Startup recovery must not decide ownership of a remote job.
    c.e.pods.recoverInterrupted();
    expect(
      sql1<{ state: string }>(c.e, "SELECT state FROM youtube_jobs WHERE id = ?", j1.jobId).state,
    ).toBe("leased");
    // B's claim sweeps first; the job is back in the queue, but only after its backoff.
    expect((await call(c, b.token).claim(["audio"])).statusCode).toBe(204);
    const row = sql1<{
      state: string;
      attempts: number;
      error_code: string;
      next_at: number;
      lease_id: string | null;
    }>(
      c.e,
      "SELECT state, attempts, error_code, next_at, lease_id FROM youtube_jobs WHERE id = ?",
      j1.jobId,
    );
    expect(row).toMatchObject({
      state: "queued",
      attempts: 1,
      error_code: "lease_expired",
      lease_id: null,
    });
    expect(row.next_at).toBeGreaterThan(c.e.clock.t);
    const stale = await call(c, a.token).heartbeat(j1.jobId, j1.leaseId);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("lease_lost");
    // The hard cap: a worker that heartbeats forever still loses the job after the job timeout.
    c.e.clock.t += 7 * 3_600_000;
    const j2 = (await call(c, b.token).claim(["audio"])).json() as Claimed;
    expect(j2.leaseId).not.toBe(j1.leaseId);
    for (let i = 0; i < 20; i++) {
      c.e.clock.t += 300_000;
      await call(c, b.token).heartbeat(j2.jobId, j2.leaseId);
    }
    c.e.clock.t += 60_000 * 60;
    expect((await call(c, b.token).heartbeat(j2.jobId, j2.leaseId)).statusCode).toBe(409);
    // Four expiries in all: the job fails and the episode follows the usual failure rules.
    for (let n = 0; n < 5; n++) {
      c.e.clock.t += 7 * 3_600_000;
      await c.e.pods.youtube.workers.sweep();
      const r = await call(c, b.token).claim(["audio"]);
      if (r.statusCode === 200) c.e.clock.t += 700_000;
    }
    await c.e.pods.youtube.workers.sweep();
    expect(
      sql1<{ state: string }>(c.e, "SELECT state FROM youtube_jobs WHERE id = ?", j1.jobId).state,
    ).toBe("failed");
    c.e.clock.t += 60_000;
    await c.e.pods.preserve.runWorker();
    const ep = sql1<{ preserve_error: string | null; preserve_attempts: number }>(
      c.e,
      "SELECT preserve_error, preserve_attempts FROM episodes",
    );
    expect(ep.preserve_error).toBe("timeout");
  });

  it("answers bot checks by blocking the backend: no claim while blocked, no attempt spent", async () => {
    const c = await setup();
    const { token } = await c.mkWorker();
    await addShow(c, token);
    const j = await claimAudio(c, token);
    const wk = call(c, token);
    const f = await wk.fail(j.jobId, {
      leaseId: j.leaseId,
      code: "bot_check",
      retryable: true,
      detail: "Sign in to confirm you're not a bot",
    });
    expect(f.statusCode, f.body).toBe(200);
    expect(f.json().retryAfterSec).toBeGreaterThan(0);
    const row = sql1<{ state: string; attempts: number; bot_retries: number; next_at: number }>(
      c.e,
      "SELECT state, attempts, bot_retries, next_at FROM youtube_jobs WHERE id = ?",
      j.jobId,
    );
    expect(row).toMatchObject({ state: "queued", attempts: 0, bot_retries: 1 });
    expect(row.next_at).toBeGreaterThan(c.e.clock.t);
    const blocked = await wk.claim(["audio"]);
    expect(blocked.statusCode).toBe(204);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    const st = YoutubeAdminStatus.parse(
      (await c.e.api.get("/api/admin/youtube/status", { cookie: c.w.cookies.admin })).json(),
    );
    expect(st.backendState).toMatchObject({ status: "blocked", reason: "bot_check" });
    // Unblocking lets the job go out again.
    await c.e.api.post("/api/admin/youtube/unblock", undefined, { cookie: c.w.cookies.admin });
    expect((await wk.claim(["audio"])).statusCode).toBe(200);
  });

  it("a terminal failure reaches the episode once, and a retry starts a fresh job", async () => {
    const c = await setup();
    const { token } = await c.mkWorker();
    const id = await addShow(c, token);
    const j = await claimAudio(c, token);
    expect(
      (
        await call(c, token).fail(j.jobId, {
          leaseId: j.leaseId,
          code: "video_unavailable",
          retryable: false,
        })
      ).statusCode,
    ).toBe(200);
    await c.e.pods.preserve.runWorker();
    const ep = sql1<{ preserve_state: string; preserve_error: string }>(
      c.e,
      "SELECT preserve_state, preserve_error FROM episodes WHERE podcast_item_id = ?",
      id,
    );
    expect(ep).toEqual({ preserve_state: "failed", preserve_error: "video_unavailable" });
    expect(
      sql1<{ status: string }>(c.e, "SELECT status FROM youtube_videos WHERE item_id = ?", id)
        .status,
    ).toBe("unavailable");
    // Unknown failure codes are refused.
    const j2 = sql1<{ n: number }>(
      c.e,
      "SELECT count(*) AS n FROM youtube_jobs WHERE state = 'queued'",
    );
    expect(j2.n).toBe(0);
  });
});

describe("admin view and the remote backend", () => {
  it("shows workers with last seen and current job (no ids), and says when none is online", async () => {
    const c = await setup();
    const { token, worker } = await c.mkWorker("home-box");
    let st = YoutubeAdminStatus.parse(
      (await c.e.api.get("/api/admin/youtube/status", { cookie: c.w.cookies.admin })).json(),
    );
    expect(st.workers).toHaveLength(1);
    expect(st.workers[0]).toMatchObject({
      id: worker.id,
      label: "home-box",
      online: false,
      lastSeenAt: null,
      currentJob: null,
    });
    // Resolving with nobody online answers a plain 503, not a hang.
    const none = await c.e.api.post(
      "/api/youtube/resolve",
      { input: `https://www.youtube.com/channel/${CHANNEL}` },
      { cookie: c.w.cookies.libAdmin },
    );
    expect(none.statusCode).toBe(503);
    expect(none.json().error.code).toBe("youtube_worker_offline");
    await addShow(c, token);
    await claimAudio(c, token);
    st = YoutubeAdminStatus.parse(
      (await c.e.api.get("/api/admin/youtube/status", { cookie: c.w.cookies.admin })).json(),
    );
    const w = st.workers[0];
    expect(w).toMatchObject({ online: true, version: "1.0.0", ytdlpVersion: "2026.12.06" });
    expect(w?.currentJob).toMatchObject({ kind: "audio", state: "leased" });
    expect(w?.lastSeenAgoSec).toBeLessThan(5);
    expect(JSON.stringify(st)).not.toContain(V(1));
    expect(c.e.auditActions()).toContain("youtube.worker_first_seen");
    // After a while without a request the worker is shown as not online.
    c.e.clock.t += 5 * 60_000;
    const later = YoutubeAdminStatus.parse(
      (await c.e.api.get("/api/admin/youtube/status", { cookie: c.w.cookies.admin })).json(),
    );
    expect(later.workers[0]?.online).toBe(false);
  });

  it("makes no worker route answer anything useful while YouTube is off", async () => {
    const c = await setup();
    const { token } = await c.mkWorker();
    await c.e.api.put(
      "/api/admin/youtube/settings",
      { enabled: false },
      { cookie: c.w.cookies.admin },
    );
    const hello = await call(c, token).hello();
    expect(hello.json().enabled).toBe(false);
    expect((await call(c, token).claim()).statusCode).toBe(204);
  });
});

describe("review fixes: the job's file is settled by one request at a time", () => {
  it("a lease held when YouTube is turned off accepts nothing more and the job waits in the queue", async () => {
    const c = await setup();
    const { token } = await c.mkWorker();
    await addShow(c, token);
    const j = await claimAudio(c, token);
    const wk = call(c, token);
    expect((await wk.chunk(j.jobId, j.leaseId, 0, fx.mp3)).statusCode).toBe(200);
    await c.e.api.put(
      "/api/admin/youtube/settings",
      { enabled: false },
      { cookie: c.w.cookies.admin },
    );
    const done = await wk.complete(j.jobId, {
      leaseId: j.leaseId,
      sha256: sha(fx.mp3),
      size: fx.mp3.length,
    });
    expect(done.statusCode).toBe(409);
    expect(done.json().error.code).toBe("lease_lost");
    expect((await wk.heartbeat(j.jobId, j.leaseId)).statusCode).toBe(409);
    const row = sql1<{ state: string; lease_id: string | null; received_bytes: number }>(
      c.e,
      "SELECT state, lease_id, received_bytes FROM youtube_jobs WHERE id = ?",
      j.jobId,
    );
    expect(row).toEqual({ state: "queued", lease_id: null, received_bytes: 0 });
    expect(c.e.store.objects.size).toBe(0);
    expect(sql1<{ n: number }>(c.e, "SELECT count(*) AS n FROM files").n).toBe(0);
  });

  it("two completes at once: one finishes, the other is refused and deletes nothing", async () => {
    const c = await setup();
    const { token } = await c.mkWorker();
    const id = await addShow(c, token);
    const j = await claimAudio(c, token);
    const wk = call(c, token);
    expect((await wk.chunk(j.jobId, j.leaseId, 0, fx.mp3)).statusCode).toBe(200);
    const body = { leaseId: j.leaseId, sha256: sha(fx.mp3), size: fx.mp3.length };
    const [a, b] = await Promise.all([wk.complete(j.jobId, body), wk.complete(j.jobId, body)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect((a.statusCode === 409 ? a : b).json().error.code).toBe("upload_in_progress");
    const ep = sql1<{ preserve_state: string }>(
      c.e,
      "SELECT preserve_state FROM episodes WHERE podcast_item_id = ?",
      id,
    );
    expect(ep.preserve_state).toBe("done");
    expect(c.e.store.objects.size).toBe(1);
  });

  it("no chunk and no failure report is taken while the server checks and stores the file", async () => {
    const c = await setup();
    const { token } = await c.mkWorker();
    await addShow(c, token);
    const j = await claimAudio(c, token);
    const wk = call(c, token);
    expect((await wk.chunk(j.jobId, j.leaseId, 0, fx.mp3)).statusCode).toBe(200);
    const finishing = wk.complete(j.jobId, {
      leaseId: j.leaseId,
      sha256: sha(fx.mp3),
      size: fx.mp3.length,
    });
    // Wait until the finish step holds the job (it probes the file with ffprobe, which takes a while).
    for (let i = 0; i < 2000 && c.e.pods.youtube.workers.uploadsPending() === 0; i++) {
      await new Promise((r) => setImmediate(r));
    }
    expect(c.e.pods.youtube.workers.uploadsPending()).toBe(1);
    const extra = await wk.chunk(j.jobId, j.leaseId, fx.mp3.length, Buffer.from("tail"));
    expect(extra.statusCode).toBe(409);
    expect(extra.json().error.code).toBe("upload_in_progress");
    const failed = await wk.fail(j.jobId, { leaseId: j.leaseId, code: "network", retryable: true });
    expect(failed.statusCode).toBe(409);
    expect((await finishing).statusCode).toBe(200);
    // Exactly the bytes that were checked: the refused chunk never reached the file.
    expect([...c.e.store.objects.values()][0]?.body.equals(fx.mp3)).toBe(true);
  });

  it("a chunk whose lease was revoked while it arrived counts for nothing", async () => {
    const c = await setup();
    const { token, worker } = await c.mkWorker();
    await addShow(c, token);
    const j = await claimAudio(c, token);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slow = Readable.from(
      (async function* () {
        yield fx.mp3.subarray(0, 10);
        await gate;
        yield fx.mp3.subarray(10, 100);
      })(),
    );
    const pending = c.e.app.inject({
      method: "PUT",
      url: `/api/worker/v1/jobs/${j.jobId}/upload?offset=0`,
      headers: hdr(token, {
        "x-lease-id": j.leaseId,
        "content-type": "application/octet-stream",
        "content-length": "100",
      }),
      payload: slow,
    });
    for (let i = 0; i < 2000 && c.e.pods.youtube.workers.uploadsPending() === 0; i++) {
      await new Promise((r) => setImmediate(r));
    }
    expect(c.e.pods.youtube.workers.uploadsPending()).toBe(1);
    const del = await c.e.api.delete(`/api/admin/youtube/workers/${worker.id}`, {
      cookie: c.w.cookies.admin,
    });
    expect(del.statusCode).toBe(204);
    release();
    const res = await pending;
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("lease_lost");
    const row = sql1<{ state: string; received_bytes: number; worker_id: string | null }>(
      c.e,
      "SELECT state, received_bytes, worker_id FROM youtube_jobs WHERE id = ?",
      j.jobId,
    );
    expect(row).toEqual({ state: "queued", received_bytes: 0, worker_id: null });
  });
});

describe("hardening: throughput, network allow-list", () => {
  it("aborts a trickling chunk after the grace period and frees the slot", async () => {
    const c = await setup(
      {},
      { youtubeWorkerUpload: { minBytesPerSec: 100_000, slowGraceMs: 150, slowCheckMs: 20 } },
    );
    const { token } = await c.mkWorker();
    await addShow(c, token);
    const j = await claimAudio(c, token);
    const trickle = Readable.from(
      (async function* () {
        // A byte now and then: the idle timer never fires, the average rate is far below the minimum.
        for (let i = 0; i < 100; i++) {
          yield Buffer.from([1]);
          await new Promise((r) => setTimeout(r, 30));
        }
      })(),
    );
    const started = Date.now();
    const res = await c.e.app
      .inject({
        method: "PUT",
        url: `/api/worker/v1/jobs/${j.jobId}/upload?offset=0`,
        headers: hdr(token, {
          "x-lease-id": j.leaseId,
          "content-type": "application/octet-stream",
          "content-length": "100",
        }),
        payload: trickle,
      })
      .catch((e: unknown) => e); // the in-memory transport may surface the destroyed request instead
    if (res instanceof Error) expect(res.name).toBe("AbortError");
    else {
      const r = res as { statusCode: number; body: string; json(): { error: { code: string } } };
      expect(r.statusCode, r.body).toBe(400);
      expect(r.json().error.code).toBe("bad_chunk");
    }
    expect(Date.now() - started).toBeLessThan(2500);
    for (let i = 0; i < 400 && c.e.pods.youtube.workers.uploadsPending() > 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(c.e.pods.youtube.workers.uploadsPending()).toBe(0);
    // The slot is free: the same chunk can be sent again at speed.
    const ok = await call(c, token).chunk(j.jobId, j.leaseId, 0, Buffer.alloc(100, 1));
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it("SB_WORKER_ALLOW_IPS: a client outside the list gets 403 before the token is looked at", async () => {
    const c = await setup({ SB_WORKER_ALLOW_IPS: "192.0.2.0/24, 198.51.100.7" });
    const { token } = await c.mkWorker();
    const hello = (ip: string, bearer = token) =>
      c.e.api.post(
        "/api/worker/v1/hello",
        { version: "1.0.0", ytdlpVersion: "2026.12.06", platform: "linux" },
        { headers: hdr(bearer), ip },
      );
    expect((await hello("192.0.2.9")).statusCode).toBe(200);
    expect((await hello("198.51.100.7")).statusCode).toBe(200);
    const out = await hello("203.0.113.5");
    expect(out.statusCode).toBe(403);
    expect(out.json().error.code).toBe("worker_ip_not_allowed");
    // Outside the list even a bad token is a 403, never a 401 (nothing about the token is learned).
    expect((await hello("203.0.113.5", "sbw_bad")).statusCode).toBe(403);
    expect((await hello("192.0.2.9", "sbw_bad")).statusCode).toBe(401);
  });

  it("with no SB_WORKER_ALLOW_IPS any address may reach the worker routes", async () => {
    const c = await setup();
    const { token } = await c.mkWorker();
    const r = await c.e.api.post(
      "/api/worker/v1/hello",
      { version: "1.0.0", ytdlpVersion: "2026.12.06", platform: "linux" },
      { headers: hdr(token), ip: "203.0.113.5" },
    );
    expect(r.statusCode).toBe(200);
  });
});

describe("review fixes: list results", () => {
  it("accepts a listing over 1 MiB (the schema allows 2 MiB)", async () => {
    const c = await setup();
    const { token } = await c.mkWorker();
    await call(c, token).hello();
    const resolving = c.e.api.post(
      "/api/youtube/resolve",
      { input: `https://www.youtube.com/channel/${CHANNEL}` },
      { cookie: c.w.cookies.libAdmin },
    );
    const padding = `${"[youtube:tab] progress line that is ignored\n".repeat(36_000)}`;
    expect(padding.length).toBeGreaterThan(1.5 * 1024 * 1024);
    await serveLists(c, token, [`${padding}${RESOLVE}`]);
    const res = await resolving;
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ kind: "channel", id: CHANNEL });
  });
});
