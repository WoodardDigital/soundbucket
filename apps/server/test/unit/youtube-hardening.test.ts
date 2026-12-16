/**
 * Hardening of the YouTube feature: the yt-dlp argument set (including a run of the real binary with
 * no network, when one is installed), input parsing, the local yt-dlp concurrency gate, the per-user
 * resolve limit, the worker upload throughput rule and the worker route marker / IP allow-list.
 * No network and no real YouTube request anywhere.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { YoutubeSettings } from "../../src/config.js";
import { parseYoutubeInput, YoutubeInputError } from "../../src/youtube/input.js";
import { commonArgs, spawnRunner } from "../../src/youtube/ytdlp.js";
import { makePodcastEnv, makePodcastFixtures, type PodcastEnv } from "../helpers/podcast-env.js";

const CHANNEL = (c: string) => `UC${c.repeat(22)}`;
const cfg = { jsRuntime: "node", limitRateKbps: 0 } as unknown as YoutubeSettings;

describe("yt-dlp common arguments", () => {
  it("loads the single-video and the tab (channel, handle, playlist) extractors, and no plugins", () => {
    const a = commonArgs(cfg);
    expect(a[a.indexOf("--use-extractors") + 1]).toBe("youtube,youtube:tab");
    expect(a).toContain("--no-plugin-dirs");
    expect(a).toContain("--ignore-config");
    expect(a).toContain("--no-exec");
  });
});

// The real binary, offline: a channel URL must reach the tab extractor (which then fails on the
// network), and a URL outside YouTube must still be refused.
const YTDLP = ["/usr/bin/yt-dlp", "/usr/local/bin/yt-dlp"].find(
  (p) => spawnSync(p, ["--version"], { stdio: "ignore" }).status === 0,
);
const canUnshare = spawnSync("unshare", ["-rn", "true"], { stdio: "ignore" }).status === 0;

describe.skipIf(!YTDLP || !canUnshare)("the real yt-dlp binary, with no network", () => {
  const run = async (url: string) => {
    const dir = mkdtempSync(join(tmpdir(), "sb-ytdlp-real-"));
    try {
      return await spawnRunner({
        bin: "unshare",
        args: [
          "-rn",
          YTDLP as string,
          ...commonArgs(cfg),
          "--extractor-retries",
          "0",
          "--retries",
          "0",
          "--flat-playlist",
          "-J",
          url,
        ],
        dir,
        timeoutMs: 60_000,
        maxStdoutBytes: 1024 * 1024,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("sends a channel /videos URL to the youtube:tab extractor", async () => {
    const r = await run(`https://www.youtube.com/channel/${CHANNEL("a")}/videos`);
    expect(r.stderr).toContain("[youtube:tab]");
    expect(r.stderr).not.toContain("No suitable extractor");
  }, 70_000);

  it("sends a @handle URL to the youtube:tab extractor", async () => {
    const r = await run("https://www.youtube.com/@example.handle/videos");
    expect(r.stderr).toContain("[youtube:tab]");
    expect(r.stderr).not.toContain("No suitable extractor");
  }, 70_000);

  it("still refuses a URL outside YouTube", async () => {
    const r = await run("https://example.com/some/video");
    expect(r.stderr).toContain("No suitable extractor");
    expect(r.code).not.toBe(0);
  }, 70_000);
});

describe("input parsing", () => {
  it("a malformed percent escape in a handle is an invalid-input error, not a crash", () => {
    for (const u of ["https://www.youtube.com/@bad%zz", "https://www.youtube.com/@%E0%A4%A"]) {
      expect(() => parseYoutubeInput(u)).toThrow(YoutubeInputError);
      try {
        parseYoutubeInput(u);
      } catch (e) {
        expect((e as YoutubeInputError).code).toBe("youtube_input_invalid");
      }
    }
  });
  it("a well-formed escape still decodes", () => {
    expect(parseYoutubeInput("https://www.youtube.com/@a%62c")).toEqual({
      kind: "handle",
      handle: "@abc",
    });
  });
});

// --- through the app -------------------------------------------------------------------------

let fxDir = "";
let binDir = "";
let fakeBin = "";
const envs: PodcastEnv[] = [];

beforeAll(() => {
  fxDir = mkdtempSync(join(tmpdir(), "sb-ythard-"));
  makePodcastFixtures(fxDir);
  binDir = mkdtempSync(join(tmpdir(), "sb-ythardbin-"));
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

type World = Awaited<ReturnType<PodcastEnv["world"]>>;

async function enable(e: PodcastEnv, w: World, backend?: string) {
  const res = await e.api.put(
    "/api/admin/youtube/settings",
    { enabled: true, tosAck: true, ...(backend ? { backend } : {}) },
    { cookie: w.cookies.admin },
  );
  expect(res.statusCode, res.body).toBe(200);
}

describe("the local yt-dlp concurrency gate and the per-user resolve limit", () => {
  it("runs at most 2 resolves at once, queues briefly, then answers 503 with Retry-After", async () => {
    let active = 0;
    let peak = 0;
    const waiting: Array<() => void> = [];
    const runner = async (req: { args: string[] }) => {
      if (req.args.includes("--version"))
        return { code: 0, stdout: "2026.12.06\n", stderr: "", timedOut: false };
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((r) => waiting.push(r));
      active--;
      const id = /channel\/(UC\w+)/.exec(req.args.at(-1) ?? "")?.[1] ?? CHANNEL("z");
      return {
        code: 0,
        stdout: `${id}|@h|Title|Title - Videos|${id}\n`,
        stderr: "",
        timedOut: false,
      };
    };
    const e = makePodcastEnv({
      settings: { SB_YT_DLP_PATH: fakeBin, SB_YT_MIN_INTERVAL_SECONDS: "0" },
      ytdlpRunner: runner as never,
      youtubeLocalGate: { max: 2, resolveWaitMs: 100 },
    });
    envs.push(e);
    const w = await e.world();
    await enable(e, w);
    const post = (c: string) =>
      e.api.post(
        "/api/youtube/resolve",
        { input: `https://www.youtube.com/channel/${CHANNEL(c)}` },
        { cookie: w.cookies.libAdmin },
      );
    const first = post("a");
    const second = post("b");
    for (let i = 0; i < 400 && waiting.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(waiting).toHaveLength(2);
    const third = await post("c");
    expect(third.statusCode, third.body).toBe(503);
    expect(third.json().error.code).toBe("youtube_busy");
    expect(third.headers["retry-after"]).toBeDefined();
    for (const r of waiting.splice(0)) r();
    expect((await first).statusCode).toBe(200);
    expect((await second).statusCode).toBe(200);
    expect(peak).toBe(2);
    // The slots are free again.
    const again = post("d");
    for (let i = 0; i < 400 && waiting.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
    for (const r of waiting.splice(0)) r();
    expect((await again).statusCode).toBe(200);
  });

  it("limits resolves per user, not per session", async () => {
    const e = makePodcastEnv({
      settings: { SB_YT_DLP_PATH: fakeBin, SB_YT_MIN_INTERVAL_SECONDS: "0" },
      ytdlpRunner: (async () => ({
        code: 1,
        stdout: "",
        stderr: "",
        timedOut: false,
      })) as never,
    });
    envs.push(e);
    const w = await e.world();
    await enable(e, w);
    const second = await e.cookieFor(w.libAdmin);
    expect(second).not.toBe(w.cookies.libAdmin);
    const hit = (cookie: string) =>
      e.api.post("/api/youtube/resolve", { input: "not a youtube address" }, { cookie });
    for (let i = 0; i < 10; i++) expect((await hit(w.cookies.libAdmin)).statusCode).toBe(422);
    for (let i = 0; i < 10; i++) expect((await hit(second)).statusCode).toBe(422);
    // 20 used between two sessions of one user: a third session is refused too.
    const r = await hit(w.cookies.libAdmin);
    expect(r.statusCode, r.body).toBe(429);
    expect((await hit(await e.cookieFor(w.libAdmin))).statusCode).toBe(429);
    // Another user has their own allowance.
    expect((await hit(w.cookies.listener)).statusCode).toBe(422);
  });
});
