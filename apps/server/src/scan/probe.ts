import { spawn } from "node:child_process";
import { redactUrls } from "../lib/redact.js";

export interface ProbeChapter {
  startMs: number;
  endMs: number;
  title: string | null;
}

export interface ProbeResult {
  durationMs: number | null;
  bitrate: number | null;
  codec: string | null;
  sampleRate: number | null;
  channels: number | null;
  /** Format tags with lower-cased keys. */
  tags: Record<string, string>;
  chapters: ProbeChapter[];
  /** Index of the first stream flagged `attached_pic`, or null. */
  attachedPicStream: number | null;
}

export type ProbeOutcome = { ok: true; result: ProbeResult } | { ok: false; error: string };

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : Number.NaN;
  return Number.isFinite(n) ? n : null;
};
const lowerTags = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!isObj(v)) return out;
  for (const [k, val] of Object.entries(v)) {
    if (typeof val === "string" || typeof val === "number") out[k.toLowerCase()] = String(val);
  }
  return out;
};

/** Parse `ffprobe -of json -show_format -show_streams -show_chapters` output. Pure. */
export function parseProbeJson(text: string): ProbeResult | null {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(root) || !isObj(root.format)) return null;
  const format = root.format;
  const streams = Array.isArray(root.streams) ? root.streams.filter(isObj) : [];
  const audio = streams.find((s) => s.codec_type === "audio");
  const dur = num(format.duration);
  const tags = lowerTags(format.tags);
  // Some containers keep the tags on the audio stream rather than the format.
  if (audio) for (const [k, v] of Object.entries(lowerTags(audio.tags))) tags[k] ??= v;

  const chapters: ProbeChapter[] = [];
  for (const c of Array.isArray(root.chapters) ? root.chapters.filter(isObj) : []) {
    const s = num(c.start_time);
    const e = num(c.end_time);
    if (s === null || e === null) continue;
    const ct = lowerTags(c.tags);
    chapters.push({
      startMs: Math.round(s * 1000),
      endMs: Math.round(e * 1000),
      title: ct.title?.trim() || null,
    });
  }
  const pic = streams.find((s) => isObj(s.disposition) && s.disposition.attached_pic === 1);
  return {
    durationMs: dur === null ? null : Math.round(dur * 1000),
    bitrate: num(format.bit_rate),
    codec: typeof audio?.codec_name === "string" ? audio.codec_name : null,
    sampleRate: num(audio?.sample_rate),
    channels: num(audio?.channels),
    tags,
    chapters,
    attachedPicStream: pic ? (num(pic.index) ?? null) : null,
  };
}

export interface RunOptions {
  file: string;
  args: string[];
  timeoutMs: number;
  /** Stop reading (and kill) when stdout exceeds this many bytes. */
  maxStdout?: number;
  /** Working directory of the child (default: ours). */
  cwd?: string;
}

export interface RunResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  overflow: boolean;
}

/** `spawn(file, args)` (never a shell) with a timeout and a kill. */
export function runProcess({
  file,
  args,
  timeoutMs,
  maxStdout = 4 * 1024 * 1024,
  cwd,
}: RunOptions): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], shell: false, cwd });
    const out: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let timedOut = false;
    let overflow = false;
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr, timedOut, overflow });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (b: Buffer) => {
      size += b.length;
      if (size > maxStdout) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      out.push(b);
    });
    child.stderr.on("data", (b: Buffer) => {
      stderr = (stderr + b.toString("utf8")).slice(-4000);
    });
    child.on("error", (err) => {
      stderr += err.message;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

export interface ProbeSettings {
  ffprobePath: string;
  timeoutMs: number;
  userAgent: string;
}

/** ffmpeg demuxer names pinned per file extension, so content never chooses the demuxer. */
const DEMUXER_BY_EXT: Record<string, string> = {
  ".mp3": "mp3",
  ".m4a": "mov,mp4,m4a,3gp,3g2,mj2",
  ".m4b": "mov,mp4,m4a,3gp,3g2,mj2",
  ".aac": "aac",
  ".flac": "flac",
  ".ogg": "ogg",
  ".oga": "ogg",
  ".opus": "ogg",
  ".wav": "wav",
};

/** Extension of the object key a presigned URL points at (lower-case), or "". */
export function urlKeyExtension(url: string): string {
  try {
    let name = new URL(url).pathname;
    name = name.slice(name.lastIndexOf("/") + 1);
    try {
      name = decodeURIComponent(name);
    } catch {
      // keep the raw name
    }
    const i = name.lastIndexOf(".");
    return i <= 0 ? "" : name.slice(i).toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Input options that make ffprobe/ffmpeg safe to point at bytes a user chose: the demuxer is pinned
 * from the extension (no content sniffing, so an HLS/concat/SDP text file named `.mp3` is just a bad
 * MP3) and only the protocols the presigned URL itself needs are allowed (no nested http/file/etc).
 * Returns null when the URL's extension is not one we know how to pin or the scheme is unexpected.
 */
export function guardedInputArgs(url: string, ext?: string): string[] | null {
  const format = DEMUXER_BY_EXT[ext ?? urlKeyExtension(url)];
  if (!format) return null;
  let scheme: string;
  try {
    scheme = new URL(url).protocol;
  } catch {
    return null;
  }
  let whitelist: string;
  if (scheme === "https:") whitelist = "https,tls,tcp";
  else if (scheme === "http:") whitelist = "http,tcp";
  else return null;
  return ["-protocol_whitelist", whitelist, "-f", format];
}

/** Fallback demuxers for mislabeled files. Raw ADTS ("aac") is left out: it accepts almost any bytes. */
const FALLBACK_DEMUXERS = ["mp3", "mov,mp4,m4a,3gp,3g2,mj2", "flac", "ogg", "wav"];

/**
 * Guarded argument sets to try, in order. With an explicit extension (an upload whose head matched
 * it) there is exactly one. For a stored key the extension's demuxer comes first, then the other
 * audio demuxers, so a mislabeled file (FLAC named .mp3) still scans. Every candidate is a pinned,
 * non-network demuxer behind the protocol whitelist.
 */
export function guardedInputCandidates(url: string, ext?: string): string[][] {
  const first = guardedInputArgs(url, ext);
  if (!first) return [];
  if (ext) return [first];
  const pinned = first[first.length - 1];
  return [
    first,
    ...FALLBACK_DEMUXERS.filter((f) => f !== pinned).map((f) => [...first.slice(0, -1), f]),
  ];
}

const hasAt = (b: Buffer, off: number, text: string) =>
  b.length >= off + text.length && b.toString("latin1", off, off + text.length) === text;

/** True when the first bytes of a file plausibly belong to the container its extension claims. */
export function audioMagicOk(ext: string, b: Buffer): boolean {
  const id3 = hasAt(b, 0, "ID3");
  const adts = b.length >= 2 && b[0] === 0xff && ((b[1] as number) & 0xf0) === 0xf0;
  const mpegSync = b.length >= 2 && b[0] === 0xff && ((b[1] as number) & 0xe0) === 0xe0;
  switch (ext) {
    case ".mp3":
      return id3 || mpegSync;
    case ".aac":
      return id3 || adts;
    case ".flac":
      return id3 || hasAt(b, 0, "fLaC");
    case ".ogg":
    case ".oga":
    case ".opus":
      return hasAt(b, 0, "OggS");
    case ".wav":
      return hasAt(b, 0, "RIFF") && hasAt(b, 8, "WAVE");
    case ".m4a":
    case ".m4b":
      return hasAt(b, 4, "ftyp");
    default:
      return false;
  }
}

/** Last 300 characters of stderr with any URL query string removed. */
export const probeErrorText = (text: string): string => redactUrls(text).trim().slice(-300);

/** ffprobe over a (presigned) URL. ffprobe reads what it needs with HTTP range requests. */
export async function probeUrl(
  url: string,
  s: ProbeSettings,
  /** Extension to pin the demuxer from when the key has none (upload staging keys). */
  ext?: string,
): Promise<ProbeOutcome> {
  const candidates = guardedInputCandidates(url, ext);
  if (candidates.length === 0) {
    return { ok: false, error: "unsupported file type or URL for ffprobe" };
  }
  let firstError: ProbeOutcome | null = null;
  for (const guard of candidates) {
    const r = await runProcess({
      file: s.ffprobePath,
      args: [
        "-v",
        "error",
        "-hide_banner",
        "-of",
        "json",
        "-show_format",
        "-show_streams",
        "-show_chapters",
        "-user_agent",
        s.userAgent,
        ...guard,
        "-i",
        url,
      ],
      timeoutMs: s.timeoutMs,
    });
    if (r.timedOut)
      return { ok: false, error: `ffprobe timed out after ${Math.round(s.timeoutMs / 1000)} s` };
    if (r.overflow) return { ok: false, error: "ffprobe output too large" };
    if (r.code !== 0) {
      firstError ??= {
        ok: false,
        error: probeErrorText(r.stderr) || `ffprobe exited with ${r.code}`,
      };
      // Only a demuxer mismatch is worth another pinned format; network and tool errors are not.
      if (r.code !== null && r.stderr.includes("Invalid data found")) continue;
      return firstError;
    }
    const result = parseProbeJson(r.stdout.toString("utf8"));
    if (!result) return { ok: false, error: "ffprobe produced unparsable output" };
    // A fallback demuxer must find real audio: some (flac) "open" nearly any bytes.
    const plausible =
      result.codec !== null && (result.sampleRate ?? 0) > 0 && (result.durationMs ?? 0) > 0;
    if (guard !== candidates[0] && !plausible) continue;
    return { ok: true, result };
  }
  return firstError ?? { ok: false, error: "ffprobe failed" };
}
