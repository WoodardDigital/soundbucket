/**
 * The worker against a fake SoundBucket server on loopback. yt-dlp is a fake runner (or a tiny shell
 * script for the process-level checks); nothing here touches YouTube.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiError, createClient, type Job } from "../src/api.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { createLogger } from "../src/log.js";
import { createWorker } from "../src/worker.js";
import {
  audioJobArgs,
  classify,
  commonArgs,
  JobRefused,
  listJobArgs,
  parseUploadedAt,
  type Runner,
  type RunRequest,
  spawnRunner,
  watchUrl,
} from "../src/ytdlp.js";

const TOKEN = `sbw_${"Ab1_-".repeat(8)}Ab1`;
const COOKIES_TEXT =
  "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSECRETNAME\tSECRETVALUE\n";
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

let dir = "";
let server: Server | null = null;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sbf-"));
});
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = null;
  rmSync(dir, { recursive: true, force: true });
});

function writeToken(t = TOKEN) {
  const p = join(dir, "token");
  writeFileSync(p, `${t}\n`);
  return p;
}

describe("configuration", () => {
  it("requires https (http only to loopback), a well-formed token, and never echoes the token", () => {
    const base = { SBF_TOKEN_FILE: writeToken(), SBF_STATE_DIR: dir };
    expect(
      loadConfig({ ...base, SBF_SERVER_URL: "https://soundbucket.example.com/" }).serverUrl,
    ).toBe("https://soundbucket.example.com");
    expect(() => loadConfig({ ...base, SBF_SERVER_URL: "http://soundbucket.example.com" })).toThrow(
      ConfigError,
    );
    expect(() => loadConfig({ ...base, SBF_SERVER_URL: "http://127.0.0.1:8080" })).not.toThrow();
    expect(() =>
      loadConfig({ ...base, SBF_SERVER_URL: "https://user:pw@soundbucket.example.com" }),
    ).toThrow(ConfigError);
    expect(() => loadConfig({ SBF_STATE_DIR: dir })).toThrow(/SBF_SERVER_URL/);
    const bad = join(dir, "bad");
    writeFileSync(bad, "sbw_tooshort-but-secret-looking");
    try {
      loadConfig({ SBF_SERVER_URL: "https://soundbucket.example.com", SBF_TOKEN_FILE: bad });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain("tooshort");
    }
    expect(() =>
      loadConfig({
        ...base,
        SBF_SERVER_URL: "https://soundbucket.example.com",
        SBF_COOKIES_FILE: join(dir, "missing"),
      }),
    ).toThrow(/cookies/);
  });

  it("does not self-update yt-dlp unless asked to, and the common flags load the tab extractor", () => {
    const base = {
      SBF_TOKEN_FILE: writeToken(),
      SBF_STATE_DIR: dir,
      SBF_SERVER_URL: "https://soundbucket.example.com",
    };
    expect(loadConfig(base).ytdlpUpdate).toBe("off");
    expect(loadConfig({ ...base, SBF_YTDLP_UPDATE: "daily" }).ytdlpUpdate).toBe("daily");
    const a = commonArgs({ jsRuntime: "node", limitRateKbps: 0 });
    expect(a[a.indexOf("--use-extractors") + 1]).toBe("youtube,youtube:tab");
    expect(a).toContain("--no-plugin-dirs");
  });

  it("scrubs anything shaped like a token from every log line", () => {
    const lines: string[] = [];
    const log = createLogger((l) => lines.push(l));
    log("warn", `oops ${TOKEN}`, { also: TOKEN });
    expect(lines.join("")).not.toContain(TOKEN);
    expect(lines.join("")).toContain("sbw_[redacted]");
  });
});

describe("what yt-dlp is asked to do", () => {
  it("builds URLs only from validated ids and refuses everything else before spawning", () => {
    expect(watchUrl("dQw4w9WgXcQ")).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    for (const bad of [
      "x",
      "https://evil.example/",
      "dQw4w9WgXcQ&list=x",
      "--exec=id",
      5,
      undefined,
    ]) {
      expect(() => watchUrl(bad)).toThrow(JobRefused);
    }
    const opts = { audioOnly: true, maxBytes: 1000, maxSeconds: 600 };
    const args = audioJobArgs({ videoId: "dQw4w9WgXcQ", options: opts }, "/work");
    expect(args.at(-1)).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(args).toContain("--no-playlist");
    expect(args.slice(args.indexOf("--max-filesize"), args.indexOf("--max-filesize") + 2)).toEqual([
      "--max-filesize",
      "1000",
    ]);
    expect(args).toContain("duration<=?600");
    expect(args.join(" ")).not.toMatch(/--exec |--cookies-from-browser/);
    expect(() =>
      audioJobArgs({ videoId: "dQw4w9WgXcQ", options: { ...opts, maxBytes: -1 } }, "/w"),
    ).toThrow(JobRefused);
    expect(() =>
      audioJobArgs(
        { videoId: "dQw4w9WgXcQ", options: { ...opts, maxSeconds: "1; rm" as never } },
        "/w",
      ),
    ).toThrow(JobRefused);
    const list = listJobArgs({
      mode: "list",
      kind: "channel",
      id: `UC${"a".repeat(22)}`,
      limit: 30,
    });
    expect(list).toContain("youtubetab:approximate_date");
    expect(list.at(-1)).toBe(`https://www.youtube.com/channel/UC${"a".repeat(22)}/videos`);
    expect(() => listJobArgs({ mode: "list", kind: "channel", id: "UCx; rm" })).toThrow(JobRefused);
    expect(() => listJobArgs({ mode: "resolve", kind: "handle", handle: "@a/../b" })).toThrow(
      JobRefused,
    );
  });

  it("classifies failures into the protocol codes, with URLs removed from the detail", () => {
    expect(classify("ERROR: Sign in to confirm you're not a bot. Use --cookies").code).toBe(
      "bot_check",
    );
    expect(classify("HTTP Error 429: Too Many Requests").code).toBe("rate_limited");
    expect(classify("ERROR: Video unavailable").retryable).toBe(false);
    const f = classify("ERROR: Unable to extract https://www.youtube.com/watch?v=abc secret=1");
    expect(f.code).toBe("extractor_broken");
    expect(f.detail).not.toContain("youtube.com");
    expect(parseUploadedAt("20260103|1767484800")).toBe(1767484800000);
    expect(parseUploadedAt("20260103|NA")).toBe(Date.UTC(2026, 0, 3));
    expect(parseUploadedAt("NA|NA")).toBeNull();
  });

  it("starts yt-dlp without a shell and without our environment (the token never reaches it)", async () => {
    const bin = join(dir, "fake-ytdlp");
    writeFileSync(bin, "#!/bin/sh\nenv\n", { mode: 0o755 });
    process.env.SBF_TOKEN_TEST = TOKEN;
    process.env.SB_SECRET_KEY = "server-secret";
    try {
      const r = await spawnRunner({
        bin,
        args: [],
        dir,
        timeoutMs: 10_000,
        maxStdoutBytes: 100_000,
      });
      expect(r.code).toBe(0);
      expect(r.stdout).not.toContain(TOKEN);
      expect(r.stdout).not.toContain("server-secret");
      expect(r.stdout).toContain(`HOME=${dir}`);
    } finally {
      delete process.env.SBF_TOKEN_TEST;
      delete process.env.SB_SECRET_KEY;
    }
  });
});

// --- a fake server ---------------------------------------------------------------------------------

interface Fake {
  url: string;
  requests: { method: string; path: string; headers: IncomingMessage["headers"] }[];
  /** Jobs handed out by claim, in order. */
  jobs: Job[];
  received: Buffer;
  /** Bytes the server already has (a resumed upload). */
  have: number;
  completed: Record<string, unknown>[];
  failed: Record<string, unknown>[];
  heartbeatStatus: number;
  chunkSizes: number[];
}

async function fakeServer(): Promise<Fake> {
  const f: Fake = {
    url: "",
    requests: [],
    jobs: [],
    received: Buffer.alloc(0),
    have: 0,
    completed: [],
    failed: [],
    heartbeatStatus: 200,
    chunkSizes: [],
  };
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const path = req.url ?? "";
      f.requests.push({ method: req.method ?? "", path, headers: req.headers });
      const send = (status: number, obj?: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(obj === undefined ? undefined : JSON.stringify(obj));
      };
      if (req.headers.authorization !== `Bearer ${TOKEN}`)
        return send(401, { error: { code: "unauthorized" } });
      if (req.headers["x-sb-worker-version"] !== "1")
        return send(426, { error: { code: "worker_upgrade_required" } });
      if (path === "/api/worker/v1/hello") {
        return send(200, {
          protocol: 1,
          workerId: "w1",
          enabled: true,
          limits: {
            chunkBytes: 100 * 1024,
            leaseSeconds: 600,
            claimWaitSeconds: 0,
            heartbeatSeconds: 60,
          },
        });
      }
      if (path === "/api/worker/v1/jobs/claim") {
        const kinds = (JSON.parse(body.toString() || "{}") as { kinds?: string[] }).kinds ?? [];
        const i = f.jobs.findIndex((j) => kinds.includes(j.kind));
        if (i < 0) return send(204, undefined, { "retry-after": "1" });
        return send(200, f.jobs.splice(i, 1)[0]);
      }
      if (/\/heartbeat$/.test(path)) {
        return f.heartbeatStatus === 200
          ? send(200, { leaseExpiresAt: 1 })
          : send(f.heartbeatStatus, { error: { code: "lease_lost" } });
      }
      if (/\/upload$/.test(path) && req.method === "GET")
        return send(200, { receivedBytes: f.have });
      if (/\/upload\?offset=\d+$/.test(path)) {
        const offset = Number(/offset=(\d+)/.exec(path)?.[1]);
        if (offset !== f.have)
          return send(409, { error: { code: "bad_offset", expectedOffset: f.have } });
        f.chunkSizes.push(body.length);
        f.received = Buffer.concat([f.received, body]);
        f.have += body.length;
        return send(200, { receivedBytes: f.have });
      }
      if (/\/complete$/.test(path)) {
        f.completed.push(JSON.parse(body.toString()));
        return send(200, { ok: true });
      }
      if (/\/fail$/.test(path)) {
        f.failed.push(JSON.parse(body.toString()));
        return send(200, { ok: true });
      }
      return send(404, { error: { code: "not_found" } });
    });
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  f.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return f;
}

function mkWorker(
  f: Fake,
  runner: Runner,
  extra: { cookies?: boolean; heartbeatMs?: number } = {},
) {
  const lines: string[] = [];
  let cookiesFile: string | null = null;
  if (extra.cookies) {
    cookiesFile = join(dir, "cookies.txt");
    writeFileSync(cookiesFile, COOKIES_TEXT);
  }
  const cfg = loadConfig({
    SBF_SERVER_URL: f.url,
    SBF_TOKEN_FILE: writeToken(),
    SBF_STATE_DIR: join(dir, "state"),
    ...(cookiesFile ? { SBF_COOKIES_FILE: cookiesFile } : {}),
  });
  mkdirSync(cfg.stateDir, { recursive: true });
  const worker = createWorker({
    cfg,
    client: createClient({ serverUrl: cfg.serverUrl, token: cfg.token }),
    runner,
    log: createLogger((l) => lines.push(l)),
    sleep: async () => undefined,
    heartbeatMs: extra.heartbeatMs,
  });
  return { worker, lines, cfg };
}

const audioJob = (o: Partial<Job> = {}): Job => ({
  jobId: "job1",
  leaseId: "lease1",
  kind: "audio",
  videoId: "dQw4w9WgXcQ",
  options: { audioOnly: true, maxBytes: 5_000_000, maxSeconds: null },
  leaseExpiresAt: 0,
  ...o,
});

const MEDIA = Buffer.alloc(250 * 1024, 7);

/** A runner that "downloads" `MEDIA` and records what it was asked. */
function mediaRunner(seen: RunRequest[]): Runner {
  return async (req) => {
    seen.push(req);
    if (req.args.includes("--no-playlist")) {
      writeFileSync(join(req.dir, "dQw4w9WgXcQ.m4a"), MEDIA);
      const i = req.args.indexOf("--print-to-file");
      writeFileSync(req.args[i + 2] as string, "20260103|1767484800");
    }
    return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
  };
}

describe("the loop", () => {
  it("hellos, claims, downloads, uploads in chunks under the server's limit, and completes with the checksum", async () => {
    const f = await fakeServer();
    const seen: RunRequest[] = [];
    const { worker, lines } = mkWorker(f, mediaRunner(seen), { cookies: true });
    const hello = await worker.hello("2026.12.06");
    expect(hello.protocol).toBe(1);
    expect(worker.chunkSize()).toBe(100 * 1024);
    f.jobs.push(audioJob());
    const claim = await createClient({ serverUrl: f.url, token: TOKEN }).claim(["audio"]);
    expect(claim.job?.jobId).toBe("job1");
    await worker.handle(claim.job as Job);
    expect(f.received.equals(MEDIA)).toBe(true);
    expect(f.chunkSizes).toEqual([102400, 102400, 51200]);
    expect(f.completed).toEqual([
      { leaseId: "lease1", sha256: sha(MEDIA), size: MEDIA.length, uploadedAt: 1767484800000 },
    ]);
    // yt-dlp ran once, with the cookies in the job dir (0600, then removed), and a URL from the id.
    const run = seen[0] as RunRequest;
    expect(run.args.at(-1)).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    const ci = run.args.indexOf("--cookies");
    expect(run.args[ci + 1]).toBe(join(run.dir, "cookies.txt"));
    expect(() => readFileSync(join(run.dir, "cookies.txt"))).toThrow(); // the job dir is gone
    // Neither the token nor the cookies reached a log line.
    const log = lines.join("\n");
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain("SECRETVALUE");
    expect(log).not.toContain("cookies.txt");
    // Every request carried the token and the protocol header, to the configured server only.
    expect(
      f.requests.every(
        (r) =>
          r.headers.authorization === `Bearer ${TOKEN}` && r.headers["x-sb-worker-version"] === "1",
      ),
    ).toBe(true);
  });

  it("resumes an upload from where the server says it stands", async () => {
    const f = await fakeServer();
    f.have = 102400;
    f.received = MEDIA.subarray(0, 102400);
    const { worker } = mkWorker(f, mediaRunner([]));
    await worker.hello();
    await worker.handle(audioJob());
    expect(f.received.equals(MEDIA)).toBe(true);
    expect(f.chunkSizes).toEqual([102400, 51200]);
    expect(f.completed).toHaveLength(1);
  });

  it("reports yt-dlp failures with a protocol code (retryable or not) and no raw output", async () => {
    const f = await fakeServer();
    const runner: Runner = async () => ({
      code: 1,
      stdout: "",
      stderr:
        "ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm you're not a bot. See https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      timedOut: false,
      aborted: false,
    });
    const { worker } = mkWorker(f, runner);
    await worker.hello();
    await worker.handle(audioJob());
    expect(f.failed).toHaveLength(1);
    expect(f.failed[0]).toMatchObject({ leaseId: "lease1", code: "bot_check", retryable: true });
    expect(String(f.failed[0]?.detail)).not.toContain("youtube.com");
    expect(f.completed).toHaveLength(0);
  });

  it("refuses a job whose id is not a video id, without starting yt-dlp", async () => {
    const f = await fakeServer();
    const seen: RunRequest[] = [];
    const { worker } = mkWorker(f, mediaRunner(seen));
    await worker.hello();
    await worker.handle(audioJob({ videoId: "https://evil.example/x" }));
    expect(seen).toHaveLength(0);
    expect(f.failed).toHaveLength(1);
  });

  it("answers a list job with the raw yt-dlp output", async () => {
    const f = await fakeServer();
    const runner: Runner = async (req) => ({
      code: 0,
      stdout: `vid00000001|1800|NA|20260101|Title\n`,
      stderr: req.args.includes("--flat-playlist") ? "" : "x",
      timedOut: false,
      aborted: false,
    });
    const { worker } = mkWorker(f, runner);
    await worker.hello();
    await worker.handle({
      jobId: "list1",
      leaseId: "l2",
      kind: "list",
      source: { mode: "list", kind: "channel", id: `UC${"a".repeat(22)}`, limit: 5 },
      leaseExpiresAt: 0,
    });
    expect(f.completed).toEqual([
      { leaseId: "l2", stdout: "vid00000001|1800|NA|20260101|Title\n" },
    ]);
  });

  it("abandons a job and stops yt-dlp when the lease is lost", async () => {
    const f = await fakeServer();
    f.heartbeatStatus = 409;
    let killed = false;
    const runner: Runner = (req) =>
      new Promise((resolve) => {
        req.signal?.addEventListener("abort", () => {
          killed = true;
          resolve({ code: null, stdout: "", stderr: "", timedOut: false, aborted: true });
        });
      });
    const { worker } = mkWorker(f, runner, { heartbeatMs: 10 });
    await worker.hello();
    await worker.handle(audioJob());
    expect(killed).toBe(true);
    expect(f.completed).toHaveLength(0);
    expect(f.failed).toHaveLength(0); // nothing to say about a job that is no longer ours
  });

  it("stops for good when the token is refused, and never retries it in a loop", async () => {
    const f = await fakeServer();
    const cfg = loadConfig({
      SBF_SERVER_URL: f.url,
      SBF_TOKEN_FILE: writeToken(`sbw_${"Z".repeat(43)}`),
      SBF_STATE_DIR: join(dir, "state"),
    });
    const worker = createWorker({
      cfg,
      client: createClient({ serverUrl: cfg.serverUrl, token: cfg.token }),
      runner: mediaRunner([]),
      log: createLogger(() => undefined),
      sleep: async () => undefined,
    });
    const ac = new AbortController();
    await expect(worker.lane(["audio"], ac.signal)).rejects.toBeInstanceOf(ApiError);
    expect(f.requests).toHaveLength(1);
  });
});
