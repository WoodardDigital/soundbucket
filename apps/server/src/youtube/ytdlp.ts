/**
 * The `ytdlp_local` backend and the yt-dlp binary it runs (YOUTUBE-ADSKIP-SPEC 9.5a).
 *
 * Subprocess safety (hard rule 4 exception): `spawn(path, args[])`, never a shell; URLs are rebuilt
 * from validated ids (`input.ts`), a member-supplied URL is never an argument; the environment is
 * rebuilt from scratch (no `SB_*`, so `SB_SECRET_KEY` never reaches the child); a private job dir,
 * a wall-clock timeout and an output cap; stderr is truncated and classified, then discarded.
 *
 * Every invocation goes through an injectable `YtdlpRunner`, so tests never start a process.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { arch } from "node:os";
import { dirname, join } from "node:path";
import type { YoutubeSettings } from "../config.js";
import type { SafeFetch } from "../podcasts/safe-fetch.js";
import {
  type AcquireJob,
  type AcquireResult,
  type BackendStatus,
  classifyYtdlpFailure,
  type ResolvedSource,
  type VideoMeta,
  type YoutubeBackend,
  YoutubeBackendError,
} from "./backend.js";
import {
  handleUrl,
  type ParsedYoutubeInput,
  sourceUrl,
  watchUrl,
  type YoutubeKind,
} from "./input.js";

export interface YtdlpRequest {
  /** Absolute path of the binary. */
  bin: string;
  args: string[];
  /** Private job directory: used as cwd and `HOME`. */
  dir: string;
  timeoutMs: number;
  /** stdout beyond this is dropped and the run fails. */
  maxStdoutBytes: number;
}

export interface YtdlpResult {
  code: number | null;
  stdout: string;
  /** Truncated to the last 4 KiB. */
  stderr: string;
  timedOut: boolean;
}

export type YtdlpRunner = (req: YtdlpRequest) => Promise<YtdlpResult>;

/** The real runner. The environment is rebuilt: only `PATH`, `HOME`, `TZ` and locale. */
export const spawnRunner: YtdlpRunner = (req) =>
  new Promise((resolve) => {
    const child = spawn(req.bin, req.args, {
      cwd: req.dir,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: req.dir,
        TZ: "UTC",
        LANG: "C.UTF-8",
      },
    });
    const out: Buffer[] = [];
    let outBytes = 0;
    let errTail = "";
    let timedOut = false;
    let overflow = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, req.timeoutMs);
    child.stdout.on("data", (b: Buffer) => {
      outBytes += b.length;
      if (outBytes > req.maxStdoutBytes) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      out.push(b);
    });
    child.stderr.on("data", (b: Buffer) => {
      errTail = (errTail + b.toString("utf8")).slice(-4096);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, stdout: "", stderr: `spawn failed: ${e.message}`, timedOut: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: overflow ? null : code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: overflow ? `${errTail}\noutput too large` : errTail,
        timedOut,
      });
    });
  });

const AUDIO_FORMAT = "ba[ext=m4a]/ba/b";
const VIDEO_FORMAT = "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b";

/** Flags every invocation carries. */
export function commonArgs(cfg: YoutubeSettings): string[] {
  const a = [
    "--ignore-config",
    "--no-warnings",
    "--no-exec",
    "--no-cache-dir",
    "--use-extractors",
    "youtube",
    "--js-runtimes",
    cfg.jsRuntime,
    "--sleep-requests",
    "1",
  ];
  if (cfg.limitRateKbps > 0) a.push("--limit-rate", `${cfg.limitRateKbps}K`);
  return a;
}

function parseDurationMs(s: string): number | null {
  if (s === "NA" || s === "" || s === "None") return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : null;
}

function parseUploadDate(s: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) ? t : null;
}

function parseLive(s: string): VideoMeta["liveStatus"] {
  if (s === "is_live") return "live";
  if (s === "is_upcoming") return "upcoming";
  if (s === "was_live" || s === "post_live") return "was_live";
  return "none";
}

/**
 * One listing line: `id|duration|live_status|upload_date|title`. The title is last and may itself
 * contain `|`. Lines of other shapes (progress, warnings) are ignored.
 */
export function parseListing(stdout: string): VideoMeta[] {
  const out: VideoMeta[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split("\n")) {
    const parts = line.replace(/\r$/, "").split("|");
    if (parts.length < 5) continue;
    const [id, dur, live, up] = parts as [string, string, string, string];
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const title = parts.slice(4).join("|").trim();
    out.push({
      id,
      title: title && title !== "NA" ? title.slice(0, 300) : id,
      durationMs: parseDurationMs(dur),
      uploadedAt: parseUploadDate(up),
      liveStatus: parseLive(live),
    });
  }
  return out;
}

export interface YtdlpLocalDeps {
  cfg: YoutubeSettings;
  runner: YtdlpRunner;
  tool: YtdlpTool;
  /** A cookies file to use for this job, or null. The caller deletes it afterwards. */
  cookies: (dir: string) => Promise<string | null>;
  tmpDir: string;
  mkJobDir?: (prefix: string) => Promise<string>;
}

const LIST_TIMEOUT_MS = 3 * 60_000;

export function createYtdlpLocal(deps: YtdlpLocalDeps): YoutubeBackend {
  const { cfg } = deps;

  async function run(args: string[], dir: string, timeoutMs: number, maxStdout = 4 * 1024 * 1024) {
    const bin = await deps.tool.binary();
    if (!bin) {
      throw new YoutubeBackendError("misconfigured", "yt-dlp is not installed");
    }
    const cookies = await deps.cookies(dir);
    const full = [...commonArgs(cfg), ...(cookies ? ["--cookies", cookies] : []), ...args];
    const res = await deps.runner({ bin, args: full, dir, timeoutMs, maxStdoutBytes: maxStdout });
    return res;
  }

  async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const { mkdtemp } = await import("node:fs/promises");
    await mkdir(deps.tmpDir, { recursive: true });
    const dir = await mkdtemp(join(deps.tmpDir, "yt-"));
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function list(url: string, limit: number, print: string[]) {
    return withDir(async (dir) => {
      const res = await run(
        ["--flat-playlist", "--playlist-end", String(limit), ...print, url],
        dir,
        LIST_TIMEOUT_MS,
      );
      if (res.code !== 0) throw classifyYtdlpFailure(res.stderr, res);
      return res.stdout;
    });
  }

  return {
    id: "ytdlp_local",

    async resolveSource(input: ParsedYoutubeInput): Promise<ResolvedSource> {
      const url =
        input.kind === "handle" ? handleUrl(input.handle) : sourceUrl(input.kind, input.id);
      const stdout = await withDir(async (dir) => {
        const res = await run(
          [
            "--flat-playlist",
            "--playlist-items",
            "1",
            "--print",
            "playlist:%(channel_id)s|%(uploader_id)s|%(channel)s|%(title)s|%(id)s",
            url,
          ],
          dir,
          LIST_TIMEOUT_MS,
        );
        if (res.code !== 0) throw classifyYtdlpFailure(res.stderr, res);
        return res.stdout;
      });
      const line = stdout.split("\n").find((l) => l.split("|").length >= 5);
      if (!line) throw new YoutubeBackendError("list_failed", "no source information");
      const [channelId, uploaderId, channel, ...rest] = line.split("|") as [
        string,
        string,
        string,
        ...string[],
      ];
      const plId = rest.pop() ?? "";
      const title = rest.join("|").trim();
      const clean = (v: string) => (v && v !== "NA" ? v : null);
      if (input.kind === "playlist") {
        return {
          kind: "playlist",
          id: input.id,
          title: clean(title) ?? input.id,
          handle: null,
        };
      }
      const id = input.kind === "channel" ? input.id : clean(channelId);
      if (!id || !/^UC[A-Za-z0-9_-]{22}$/.test(id)) {
        throw new YoutubeBackendError("list_failed", "could not resolve the channel");
      }
      void plId;
      const handleRaw = input.kind === "handle" ? input.handle : clean(uploaderId);
      return {
        kind: "channel",
        id,
        title: clean(channel) ?? clean(title)?.replace(/ - Videos$/, "") ?? id,
        handle: handleRaw?.startsWith("@") ? handleRaw : null,
      };
    },

    async listVideos(src: { kind: YoutubeKind; id: string }, opts: { limit: number }) {
      const stdout = await list(sourceUrl(src.kind, src.id), opts.limit, [
        "--print",
        "%(id)s|%(duration)s|%(live_status)s|%(upload_date)s|%(title)s",
      ]);
      return parseListing(stdout);
    },

    async acquireAudio(job: AcquireJob, dir: string): Promise<AcquireResult> {
      const args = [
        "--no-playlist",
        "--max-filesize",
        String(job.maxBytes),
        "-f",
        job.audioOnly ? AUDIO_FORMAT : VIDEO_FORMAT,
        "-o",
        join(dir, "%(id)s.%(ext)s"),
        "--paths",
        `temp:${dir}`,
      ];
      if (!job.audioOnly) args.push("--merge-output-format", "mp4");
      if (job.maxMinutes !== null) {
        args.push("--match-filters", `duration<=?${job.maxMinutes * 60}`);
      }
      args.push(watchUrl(job.videoId));
      const res = await run(args, dir, cfg.jobTimeoutMinutes * 60_000, 64 * 1024);
      if (res.code !== 0) throw classifyYtdlpFailure(res.stderr, res);
      const files = (await readdir(dir)).filter(
        (f) => f.startsWith(`${job.videoId}.`) && !/\.(part|ytdl|tmp|txt)$/i.test(f),
      );
      const name = files[0];
      if (!name) {
        // A match filter that rejected the video leaves no file and exits 0.
        throw new YoutubeBackendError(
          job.maxMinutes !== null ? "too_long" : "no_audio",
          "yt-dlp produced no file",
        );
      }
      const path = join(dir, name);
      if ((await stat(path)).size > job.maxBytes) {
        throw new YoutubeBackendError("too_large", "output over the size cap");
      }
      return { kind: "file", path, ext: name.slice(name.lastIndexOf(".") + 1).toLowerCase() };
    },

    async status(): Promise<BackendStatus> {
      const version = await deps.tool.version();
      return {
        id: "ytdlp_local",
        available: version !== null,
        reason: version === null ? "yt-dlp is not installed on this server." : null,
        version,
      };
    },
  };
}

// --- the binary on disk ------------------------------------------------------------------------

export interface ToolInfo {
  version: string | null;
  path: string | null;
  origin: "data" | "baked" | "operator" | "missing";
  lastUpdateAt: number | null;
  lastUpdateOk: boolean | null;
  canRollback: boolean;
}

interface ToolMeta {
  version?: string;
  lastUpdateAt?: number;
  lastUpdateOk?: boolean;
}

export interface YtdlpToolDeps {
  cfg: YoutubeSettings;
  dataDir: string;
  runner: YtdlpRunner;
  now: () => number;
  /** A `safeFetch` for the release host (allow-listed); absent: updates are refused. */
  fetchRelease?: SafeFetch;
  tmpDir: string;
}

export type UpdateOutcome = "ok" | "unchanged" | "failed" | "rolled_back";

const RELEASE_HOST_BASE: Record<"stable" | "nightly", string> = {
  stable: "https://github.com/yt-dlp/yt-dlp/releases/latest/download",
  nightly: "https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download",
};
export const RELEASE_ALLOW_HOSTS = ["github.com"] as const;
export const RELEASE_REDIRECT_SUFFIXES = [".githubusercontent.com"] as const;

/**
 * The updatable yt-dlp copy on the data volume (the root filesystem is read-only), seeded from the
 * pinned binary baked into the image. An operator-managed `SB_YT_DLP_PATH` is used as is and never
 * updated.
 */
export function createYtdlpTool(deps: YtdlpToolDeps) {
  const dir = join(deps.dataDir, "tools", "yt-dlp");
  const current = join(dir, "yt-dlp");
  const previous = join(dir, "yt-dlp.prev");
  const metaPath = join(dir, "version.json");
  let ready: Promise<void> | null = null;
  const versionCache = new Map<string, string | null>();

  async function exists(p: string): Promise<boolean> {
    return stat(p).then(
      (s) => s.isFile(),
      () => false,
    );
  }
  async function readMeta(): Promise<ToolMeta> {
    try {
      return JSON.parse(await readFile(metaPath, "utf8")) as ToolMeta;
    } catch {
      return {};
    }
  }
  const writeMeta = async (m: ToolMeta) => {
    await mkdir(dir, { recursive: true });
    await writeFile(metaPath, JSON.stringify(m));
  };

  async function runVersion(bin: string): Promise<string | null> {
    const res = await deps.runner({
      bin,
      args: ["--version"],
      dir: deps.tmpDir,
      timeoutMs: 30_000,
      maxStdoutBytes: 1024,
    });
    const v = res.stdout.trim().split("\n")[0]?.trim() ?? "";
    return res.code === 0 && /^[0-9][0-9A-Za-z._-]{2,40}$/.test(v) ? v : null;
  }

  async function versionOf(bin: string): Promise<string | null> {
    if (versionCache.has(bin)) return versionCache.get(bin) ?? null;
    const v = await runVersion(bin);
    versionCache.set(bin, v);
    return v;
  }

  /** At boot (and lazily): seed the data copy from the baked one when missing or older. */
  async function ensure(): Promise<void> {
    if (deps.cfg.ytdlpPath) return;
    if (!(await exists(deps.cfg.bakedPath))) return;
    await mkdir(dir, { recursive: true });
    const have = await exists(current);
    let copy = !have;
    if (have) {
      const [a, b] = await Promise.all([versionOf(current), versionOf(deps.cfg.bakedPath)]);
      copy = a === null || (b !== null && a < b);
    }
    if (!copy) return;
    const tmp = `${current}.new`;
    await copyFile(deps.cfg.bakedPath, tmp);
    await chmod(tmp, 0o755);
    await rename(tmp, current);
    versionCache.delete(current);
    const v = await versionOf(current);
    await writeMeta({ ...(await readMeta()), version: v ?? undefined });
  }

  const ensureOnce = () => {
    ready ??= ensure().catch(() => {
      ready = null;
    });
    return ready;
  };

  async function binary(): Promise<string | null> {
    if (deps.cfg.ytdlpPath) return (await exists(deps.cfg.ytdlpPath)) ? deps.cfg.ytdlpPath : null;
    await ensureOnce();
    if (await exists(current)) return current;
    return (await exists(deps.cfg.bakedPath)) ? deps.cfg.bakedPath : null;
  }

  return {
    binary,
    ensure: ensureOnce,
    async version(): Promise<string | null> {
      const bin = await binary();
      return bin ? versionOf(bin) : null;
    },
    async info(): Promise<ToolInfo> {
      const bin = await binary();
      const meta = await readMeta();
      return {
        version: bin ? await versionOf(bin) : null,
        path: null, // the path is internal; the admin sees only where it comes from
        origin: !bin
          ? "missing"
          : deps.cfg.ytdlpPath
            ? "operator"
            : bin === current
              ? "data"
              : "baked",
        lastUpdateAt: meta.lastUpdateAt ?? null,
        lastUpdateOk: meta.lastUpdateOk ?? null,
        canRollback: !deps.cfg.ytdlpPath && (await exists(previous)),
      };
    },

    /** Download the latest release, verify its SHA-256 and a `--version` self-test, then swap atomically. */
    async update(): Promise<UpdateOutcome> {
      if (deps.cfg.ytdlpPath || !deps.fetchRelease) return "failed";
      const asset = arch() === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
      const base = RELEASE_HOST_BASE[deps.cfg.channel];
      const t = deps.now();
      const fail = async (): Promise<UpdateOutcome> => {
        await writeMeta({ ...(await readMeta()), lastUpdateAt: t, lastUpdateOk: false });
        return "failed";
      };
      await ensureOnce();
      await mkdir(dir, { recursive: true });
      const tmp = join(dir, "yt-dlp.download");
      try {
        const sums = await deps.fetchRelease({
          url: `${base}/SHA2-256SUMS`,
          purpose: "youtube",
          maxBytes: 256 * 1024,
          totalTimeoutMs: 60_000,
          maxRedirects: 5,
          decode: true,
        });
        if (sums.status !== 200) {
          sums.destroy();
          return await fail();
        }
        const chunks: Buffer[] = [];
        for await (const c of sums.body) chunks.push(c as Buffer);
        const line = Buffer.concat(chunks)
          .toString("utf8")
          .split("\n")
          .find((l) => l.trim().endsWith(` ${asset}`) || l.trim().endsWith(`*${asset}`));
        const want = line?.trim().split(/\s+/)[0]?.toLowerCase();
        if (!want || !/^[0-9a-f]{64}$/.test(want)) return await fail();
        const bin = await deps.fetchRelease({
          url: `${base}/${asset}`,
          purpose: "youtube",
          maxBytes: 200 * 1024 * 1024,
          totalTimeoutMs: 10 * 60_000,
          maxRedirects: 5,
          decode: false,
        });
        if (bin.status !== 200) {
          bin.destroy();
          return await fail();
        }
        const h = createHash("sha256");
        const parts: Buffer[] = [];
        for await (const c of bin.body) {
          h.update(c as Buffer);
          parts.push(c as Buffer);
        }
        if (h.digest("hex") !== want) return await fail();
        await writeFile(tmp, Buffer.concat(parts), { mode: 0o755 });
        await chmod(tmp, 0o755);
        const newVersion = await runVersion(tmp);
        if (!newVersion) return await fail();
        const oldVersion = (await exists(current)) ? await versionOf(current) : null;
        if (oldVersion !== null && oldVersion === newVersion) return "unchanged";
        if (await exists(current)) await rename(current, previous);
        await rename(tmp, current);
        versionCache.delete(current);
        versionCache.set(current, newVersion);
        await writeMeta({ version: newVersion, lastUpdateAt: t, lastUpdateOk: true });
        return "ok";
      } catch {
        return await fail();
      } finally {
        await rm(tmp, { force: true });
      }
    },

    /** Swap back to the previous binary. */
    async rollback(): Promise<UpdateOutcome> {
      if (deps.cfg.ytdlpPath || !(await exists(previous))) return "failed";
      const swap = join(dir, "yt-dlp.swap");
      if (await exists(current)) await rename(current, swap);
      await rename(previous, current);
      if (await exists(swap)) await rename(swap, previous);
      versionCache.delete(current);
      await writeMeta({
        version: (await versionOf(current)) ?? undefined,
        lastUpdateAt: deps.now(),
        lastUpdateOk: true,
      });
      return "rolled_back";
    },

    dirOf: () => dirname(current),
  };
}

export type YtdlpTool = ReturnType<typeof createYtdlpTool>;
