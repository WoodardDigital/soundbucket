/**
 * Running yt-dlp (YOUTUBE-ADSKIP-SPEC 10.4). `spawn(bin, args[])`, never a shell. The URL is built
 * here from a validated id; nothing the server sends is ever passed on as a URL or a flag. The
 * environment is rebuilt from scratch, so the token (and everything else in ours) never reaches the
 * child. stderr is truncated and classified, never forwarded raw.
 */
import { spawn } from "node:child_process";
import type { Config } from "./config.js";

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const PLAYLIST_ID = /^(?:PL|UU|OLAK5uy_)[A-Za-z0-9_-]{10,60}$/;
const HANDLE = /^@[A-Za-z0-9._-]{3,30}$/;

export class JobRefused extends Error {}

export const watchUrl = (id: unknown): string => {
  if (typeof id !== "string" || !VIDEO_ID.test(id)) throw new JobRefused("bad video id");
  return `https://www.youtube.com/watch?v=${id}`;
};

export interface Source {
  mode: "resolve" | "list";
  kind: "channel" | "playlist" | "handle";
  id?: string;
  handle?: string;
  limit?: number;
}

function sourceUrl(s: Source): string {
  if (s.kind === "channel" && typeof s.id === "string" && CHANNEL_ID.test(s.id)) {
    return `https://www.youtube.com/channel/${s.id}/videos`;
  }
  if (s.kind === "playlist" && typeof s.id === "string" && PLAYLIST_ID.test(s.id)) {
    return `https://www.youtube.com/playlist?list=${s.id}`;
  }
  if (s.kind === "handle" && typeof s.handle === "string" && HANDLE.test(s.handle)) {
    return `https://www.youtube.com/${s.handle}/videos`;
  }
  throw new JobRefused("bad source");
}

/** Flags every run carries (the same set the server's local backend uses). */
export function commonArgs(cfg: Pick<Config, "jsRuntime" | "limitRateKbps">): string[] {
  const a = [
    "--ignore-config",
    "--no-warnings",
    "--no-exec",
    "--no-cache-dir",
    "--use-extractors",
    "youtube,youtube:tab",
    "--no-plugin-dirs",
    "--js-runtimes",
    cfg.jsRuntime,
    "--sleep-requests",
    "1",
  ];
  if (cfg.limitRateKbps > 0) a.push("--limit-rate", `${cfg.limitRateKbps}K`);
  return a;
}

export const META_FILE = "sb-meta.txt";
const LIST_PRINT = "%(id)s|%(duration)s|%(live_status)s|%(upload_date)s|%(title)s";

/** Arguments of a `list` job; the output is sent to the server raw, which parses it. */
export function listJobArgs(s: Source): string[] {
  const url = sourceUrl(s);
  if (s.mode === "resolve") {
    return [
      "--flat-playlist",
      "--playlist-items",
      "1",
      "--print",
      "playlist:%(channel_id)s|%(uploader_id)s|%(channel)s|%(title)s|%(id)s",
      "--print",
      "playlist:T:%(thumbnails)j",
      url,
    ];
  }
  const limit =
    Number.isInteger(s.limit) && (s.limit as number) > 0 ? Math.min(s.limit as number, 500) : 30;
  return [
    "--flat-playlist",
    "--extractor-args",
    "youtubetab:approximate_date",
    "--playlist-end",
    String(limit),
    "--print",
    LIST_PRINT,
    url,
  ];
}

/** Arguments of an `audio` job. */
export function audioJobArgs(
  job: {
    videoId: unknown;
    options: { audioOnly: boolean; maxBytes: number; maxSeconds: number | null };
  },
  dir: string,
): string[] {
  const url = watchUrl(job.videoId);
  const maxBytes = Number(job.options.maxBytes);
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new JobRefused("bad size cap");
  const args = [
    "--no-playlist",
    "--max-filesize",
    String(maxBytes),
    "-f",
    job.options.audioOnly ? "ba[ext=m4a]/ba/b" : "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/b",
    "-o",
    `${dir}/%(id)s.%(ext)s`,
    "--paths",
    `temp:${dir}`,
    "--print-to-file",
    "%(upload_date)s|%(timestamp)s",
    `${dir}/${META_FILE}`,
  ];
  if (!job.options.audioOnly) args.push("--merge-output-format", "mp4");
  const secs = job.options.maxSeconds;
  if (secs !== null && secs !== undefined) {
    if (!Number.isSafeInteger(secs) || secs <= 0) throw new JobRefused("bad length cap");
    args.push("--match-filters", `duration<=?${secs}`);
  }
  args.push(url);
  return args;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

export interface RunRequest {
  bin: string;
  args: string[];
  dir: string;
  timeoutMs: number;
  maxStdoutBytes: number;
  signal?: AbortSignal;
}

export type Runner = (req: RunRequest) => Promise<RunResult>;

export const spawnRunner: Runner = (req) =>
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
    let aborted = false;
    let overflow = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, req.timeoutMs);
    const onAbort = () => {
      aborted = true;
      child.kill("SIGKILL");
    };
    if (req.signal?.aborted) onAbort();
    else req.signal?.addEventListener("abort", onAbort, { once: true });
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
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: null, stdout: "", stderr: "spawn failed", timedOut: false, aborted });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: overflow ? null : code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: overflow ? `${errTail}\noutput too large` : errTail,
        timedOut,
        aborted,
      });
    });
  });

export interface Failure {
  code: string;
  retryable: boolean;
  /** At most 200 characters, with URLs removed. */
  detail: string;
}

const redact = (s: string) =>
  s
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/sbw_[A-Za-z0-9_-]+/g, "[redacted]")
    .slice(0, 200);

/** Map yt-dlp's stderr to the stable codes of the protocol (spec 9.7). */
export function classify(stderr: string, o: { timedOut?: boolean } = {}): Failure {
  const s = stderr.slice(-4096);
  const detail = redact(s.trim().split("\n").slice(-2).join(" "));
  const f = (code: string, retryable: boolean): Failure => ({ code, retryable, detail });
  if (o.timedOut) return f("timeout", true);
  if (/confirm your age|age.restricted/i.test(s)) return f("video_unavailable", false);
  if (
    /sign in to confirm (you.re|you are) not a bot|confirm you.re not a bot|use --cookies/i.test(s)
  ) {
    return f("bot_check", true);
  }
  if (/HTTP Error 429|too many requests|rate.?limit/i.test(s)) return f("rate_limited", true);
  if (/premieres? in|live event will begin|this live event|is live\b|upcoming/i.test(s)) {
    return f("live_not_ended", false);
  }
  if (
    /video unavailable|private video|this video is private|has been removed|members-only|join this channel|not available in your country|blocked it in your country|account.*terminated|copyright|no longer available/i.test(
      s,
    )
  ) {
    return f("video_unavailable", false);
  }
  if (/file is larger than max-filesize|larger than --max-filesize/i.test(s))
    return f("too_large", false);
  if (/requested format is not available|no video formats|no audio/i.test(s))
    return f("no_audio", false);
  if (
    /unable to extract|unable to download webpage.*(parse|json)|nsig|player response|signature|unsupported url|ExtractorError|Traceback|http error 403|forbidden/i.test(
      s,
    )
  ) {
    return f("extractor_broken", true);
  }
  if (
    /timed? ?out|connection (reset|refused)|temporary failure|name resolution|network is unreachable|unable to download|urlopen error/i.test(
      s,
    )
  ) {
    return f("network", true);
  }
  return f("extractor_broken", true);
}

/** Exact upload time from `upload_date|timestamp`, or null. */
export function parseUploadedAt(text: string): number | null {
  const [date = "", ts = ""] = text.trim().split("|");
  const t = Number(ts.trim());
  let ms: number | null =
    ts.trim() !== "" && Number.isFinite(t) && t > 0 ? Math.round(t * 1000) : null;
  if (ms === null) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(date.trim());
    if (m) ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }
  return ms !== null && ms >= Date.UTC(2005, 3, 23) && ms <= Date.now() + 86_400_000 ? ms : null;
}
