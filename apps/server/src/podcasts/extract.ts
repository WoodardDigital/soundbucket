/**
 * Local-file ffprobe and audio-only extraction, plus the regenerable audio cache for stream-mode
 * video episodes (phase 4 spec 4a.9). ffmpeg and ffprobe are only ever given a path this server
 * wrote under `<tmpDir>/podcasts/` or `<dataDir>/podcast-cache/`, never a URL (hard rule 4: their
 * own network stacks would bypass `safeFetch`), always via `spawn(file, args[])` and always with
 * `-protocol_whitelist file`.
 */
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, readdir, rename, rm, stat, statfs, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { probeErrorText, runProcess } from "../scan/probe.js";
import { DEFAULT_DOWNLOAD_LIMITS, type DownloadLimits, MB } from "./env.js";
import type { SafeFetch } from "./safe-fetch.js";

export interface LocalProbe {
  durationMs: number | null;
  hasAudio: boolean;
  hasVideo: boolean;
  audioCodec: string | null;
  formatName: string | null;
  bitrate: number | null;
  sampleRate: number | null;
  channels: number | null;
  /** The demuxer pinned for this file (set by `probeLocal`; reused for extraction). */
  demuxer?: string;
}

export interface ToolSettings {
  ffprobePath: string;
  ffmpegPath: string;
  timeoutMs: number;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : Number.NaN;
  return Number.isFinite(n) ? n : null;
};

export type InputKind = "mp4" | "mp3" | "aac" | "ogg" | "flac" | "wav";

/**
 * The only demuxers ffmpeg and ffprobe may use on a downloaded enclosure. Naming one with `-f`
 * stops content auto-detection, so a crafted playlist or script-like container (HLS, ffconcat,
 * ...) cannot make ffmpeg read other local files or reach obscure parsers.
 */
export const DEMUXER: Record<InputKind, string> = {
  mp4: "mov,mp4,m4a,3gp,3g2,mj2",
  mp3: "mp3",
  aac: "aac",
  ogg: "ogg",
  flac: "flac",
  wav: "wav",
};

/** Container of a file from its first bytes (magic numbers), or null when it is not one we accept. */
export function sniffInputKind(head: Buffer): InputKind | null {
  const at = (from: number, to: number) => head.toString("latin1", from, to);
  if (head.length >= 12 && at(4, 8) === "ftyp") return "mp4";
  if (at(0, 3) === "ID3") return "mp3";
  if (at(0, 4) === "OggS") return "ogg";
  if (at(0, 4) === "fLaC") return "flac";
  if (head.length >= 12 && at(0, 4) === "RIFF" && at(8, 12) === "WAVE") return "wav";
  const b0 = head[0];
  const b1 = head[1];
  if (b0 === 0xff && b1 !== undefined && (b1 & 0xe0) === 0xe0) {
    return (b1 & 0x06) === 0 ? "aac" : "mp3"; // ADTS has layer bits 00
  }
  return null;
}

/**
 * The demuxer to pin for a downloaded file of this enclosure class, from a magic-byte check.
 * A video enclosure must be an MP4 family container; audio may be any of the accepted formats.
 * Null (refuse) when the bytes do not match the class or are not recognised.
 */
export async function pinDemuxer(file: string, klass: "audio" | "video"): Promise<string | null> {
  const fh = await open(file, "r").catch(() => null);
  if (!fh) return null;
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await fh.read(buf, 0, 16, 0);
    const kind = sniffInputKind(buf.subarray(0, bytesRead));
    if (kind === null) return null;
    if (klass === "video" && kind !== "mp4") return null;
    return DEMUXER[kind];
  } finally {
    await fh.close();
  }
}

/** ffprobe arguments for a local file. Pure, so a test can assert that no URL is ever passed. */
export const buildProbeArgs = (file: string, demuxer: string): string[] => [
  "-v",
  "error",
  "-hide_banner",
  "-protocol_whitelist",
  "file",
  "-f",
  demuxer,
  "-of",
  "json",
  "-show_format",
  "-show_streams",
  "-i",
  file,
];

export function parseLocalProbe(text: string): LocalProbe | null {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(root) || !isObj(root.format)) return null;
  const streams = Array.isArray(root.streams) ? root.streams.filter(isObj) : [];
  const audio = streams.find((s) => s.codec_type === "audio");
  // Cover art in an mp3 is an attached picture, not video.
  const video = streams.find(
    (s) => s.codec_type === "video" && !(isObj(s.disposition) && s.disposition.attached_pic === 1),
  );
  const dur = num(root.format.duration);
  return {
    durationMs: dur === null ? null : Math.round(dur * 1000),
    hasAudio: audio !== undefined,
    hasVideo: video !== undefined,
    audioCodec: typeof audio?.codec_name === "string" ? audio.codec_name : null,
    formatName: typeof root.format.format_name === "string" ? root.format.format_name : null,
    bitrate: num(root.format.bit_rate),
    sampleRate: num(audio?.sample_rate),
    channels: num(audio?.channels),
  };
}

/**
 * ffprobe of a local file; null on any failure (not media, magic bytes not matching the enclosure
 * class, timeout, unreadable). The input demuxer is pinned from the magic bytes.
 */
export async function probeLocal(
  file: string,
  t: ToolSettings,
  klass: "audio" | "video" = "audio",
): Promise<LocalProbe | null> {
  const demuxer = await pinDemuxer(file, klass);
  if (demuxer === null) return null;
  const r = await runProcess({
    file: t.ffprobePath,
    args: buildProbeArgs(file, demuxer),
    timeoutMs: t.timeoutMs,
    cwd: dirname(file),
  });
  if (r.timedOut || r.overflow || r.code !== 0) return null;
  const probe = parseLocalProbe(r.stdout.toString("utf8"));
  return probe ? { ...probe, demuxer } : null;
}

/** Codecs a browser plays in an `<audio>` element. */
export const PLAYABLE_CODECS = new Set([
  "mp3",
  "aac",
  "opus",
  "vorbis",
  "flac",
  "pcm_s16le",
  "pcm_s24le",
  "pcm_s32le",
  "pcm_f32le",
  "pcm_u8",
  "pcm_s16be",
]);

export const isPlayableCodec = (codec: string | null): boolean =>
  codec !== null && PLAYABLE_CODECS.has(codec);

export interface ExtensionAndMime {
  ext: string;
  mime: string;
}

/** File extension and MIME of a probed audio-only file. */
export function audioNaming(p: LocalProbe): ExtensionAndMime {
  const fmt = p.formatName ?? "";
  const codec = p.audioCodec ?? "";
  if (codec === "mp3") return { ext: "mp3", mime: "audio/mpeg" };
  if (codec === "aac") {
    return fmt.includes("mov") || fmt.includes("mp4")
      ? { ext: "m4a", mime: "audio/mp4" }
      : { ext: "aac", mime: "audio/aac" };
  }
  if (codec === "opus") return { ext: "opus", mime: "audio/ogg" };
  if (codec === "vorbis") return { ext: "ogg", mime: "audio/ogg" };
  if (codec === "flac") return { ext: "flac", mime: "audio/flac" };
  if (codec.startsWith("pcm")) return { ext: "wav", mime: "audio/wav" };
  return { ext: "bin", mime: "application/octet-stream" };
}

export type ExtractOutcome =
  | { ok: true; path: string; ext: "m4a" | "mp3"; mime: string }
  | { ok: false; reason: "unsupported_audio_codec" | "extract_failed" | "no_audio" };

/** The remux command (args array only). `-vn -c:a copy`: lossless, no transcoding. */
export function buildExtractArgs(
  input: string,
  output: string,
  codec: "aac" | "mp3",
  demuxer: string,
): string[] {
  return [
    "-v",
    "error",
    "-nostdin",
    "-y",
    "-protocol_whitelist",
    "file",
    "-f",
    demuxer,
    "-i",
    input,
    "-map",
    "0:a:0",
    "-vn",
    "-sn",
    "-dn",
    "-map_metadata",
    "-1",
    "-c:a",
    "copy",
    "-movflags",
    "+faststart",
    ...(codec === "mp3" ? ["-f", "mp3"] : []),
    output,
  ];
}

/** Serialises ffmpeg runs: extraction concurrency is 1 globally. */
class Gate {
  private chain: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => undefined);
    return p;
  }
}
const extractGate = new Gate();

/**
 * Remux the audio track of a local video file to `<output dir>/<uuid>.m4a|.mp3`. AAC → m4a and MP3
 * → mp3 only; any other audio codec is not transcoded (`unsupported_audio_codec`).
 */
export function extractAudio(
  input: string,
  probe: LocalProbe,
  outDir: string,
  t: ToolSettings,
): Promise<ExtractOutcome> {
  return extractGate.run(async () => {
    if (!probe.hasAudio) return { ok: false, reason: "no_audio" } as const;
    const codec = probe.audioCodec;
    if (codec !== "aac" && codec !== "mp3") {
      return { ok: false, reason: "unsupported_audio_codec" } as const;
    }
    // Only a file whose container was pinned by `probeLocal` is ever remuxed.
    if (!probe.demuxer) return { ok: false, reason: "extract_failed" } as const;
    await mkdir(outDir, { recursive: true });
    const ext = codec === "aac" ? "m4a" : "mp3";
    const out = join(outDir, `${randomUUID()}.${ext}`);
    const r = await runProcess({
      file: t.ffmpegPath,
      args: buildExtractArgs(input, out, codec, probe.demuxer),
      timeoutMs: t.timeoutMs,
      maxStdout: 1024,
      cwd: outDir,
    });
    if (r.code !== 0 || r.timedOut) {
      await rm(out, { force: true });
      return { ok: false, reason: "extract_failed" } as const;
    }
    return { ok: true, path: out, ext, mime: ext === "m4a" ? "audio/mp4" : "audio/mpeg" } as const;
  });
}

// ---------------------------------------------------------------------------------------------
// Audio cache for stream-mode video episodes (works on a read-only bucket: no bucket request)
// ---------------------------------------------------------------------------------------------

export interface CacheEpisode {
  id: string;
  enclosureUrl: string;
}

export type CacheState =
  | { state: "ready"; size: number; path: string; ext: "m4a" | "mp3"; etag: string }
  | { state: "preparing"; bytesDone: number }
  | { state: "none" };

export interface AudioCacheDeps {
  dir: string;
  tmpDir: string;
  maxBytes: number;
  maxEpisodeBytes: number;
  tools: ToolSettings;
  fetch: SafeFetch;
  now: () => number;
  /** Concurrent downloads/builds (default 2); extra requests queue. */
  maxConcurrent?: number;
  /** Free space kept after a download (default 1 GiB). Tests lower it. */
  headroomBytes?: number;
  downloadLimits?: Partial<DownloadLimits>;
}

export const CACHE_IDLE_MS = 7 * 86_400_000;
const FAILURE_TTL_MS = 10 * 60_000;

export class AudioCache {
  private readonly jobs = new Map<string, { bytesDone: number; promise: Promise<void> }>();
  private readonly failures = new Map<string, { reason: string; at: number }>();
  private known = 0;

  constructor(private readonly deps: AudioCacheDeps) {}

  private base(ep: CacheEpisode): string {
    const h = createHash("sha256").update(ep.enclosureUrl).digest("hex").slice(0, 8);
    return `${ep.id}-${h}`;
  }

  private async find(ep: CacheEpisode): Promise<{ path: string; ext: "m4a" | "mp3" } | null> {
    for (const ext of ["m4a", "mp3"] as const) {
      const path = join(this.deps.dir, `${this.base(ep)}.${ext}`);
      const s = await stat(path).catch(() => null);
      if (s?.isFile()) return { path, ext };
    }
    return null;
  }

  /** Strong ETag: the sha-256 prefix of the file name and size (the file is immutable once built). */
  private etagOf(path: string, size: number): string {
    return createHash("sha256").update(`${path}:${size}`).digest("hex").slice(0, 32);
  }

  async state(ep: CacheEpisode): Promise<CacheState> {
    const job = this.jobs.get(ep.id);
    if (job) return { state: "preparing", bytesDone: job.bytesDone };
    const hit = await this.find(ep);
    if (!hit) return { state: "none" };
    const s = await stat(hit.path);
    return {
      state: "ready",
      size: s.size,
      path: hit.path,
      ext: hit.ext,
      etag: this.etagOf(hit.path, s.size),
    };
  }

  /** The reason of a recent failed preparation, if any. */
  failure(ep: CacheEpisode): string | null {
    const f = this.failures.get(ep.id);
    if (!f) return null;
    if (this.deps.now() - f.at > FAILURE_TTL_MS) {
      this.failures.delete(ep.id);
      return null;
    }
    return f.reason;
  }

  /** Mark a cached file as used (least-recently-used eviction and the 7-day idle expiry). */
  async touch(path: string): Promise<void> {
    const t = new Date(this.deps.now());
    await utimes(path, t, t).catch(() => undefined);
  }

  /** Idempotent: queue building the audio-only file. Resolves when started (not when done). */
  prepare(ep: CacheEpisode): void {
    if (this.jobs.has(ep.id)) return;
    this.failures.delete(ep.id);
    const job = { bytesDone: 0, promise: Promise.resolve() };
    job.promise = this.slot(() => this.build(ep, job))
      .catch((err: unknown) => {
        const reason = err instanceof CacheError ? err.reason : "extract_failed";
        this.failures.set(ep.id, { reason, at: this.deps.now() });
      })
      .finally(() => {
        this.jobs.delete(ep.id);
      });
    this.jobs.set(ep.id, job);
  }

  /** At most `maxConcurrent` builds download and write at once; the rest wait here. */
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    const max = this.deps.maxConcurrent ?? 2;
    if (this.active >= max) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  /** Resolves when no preparation is running (tests and shutdown). */
  async idle(): Promise<void> {
    while (this.jobs.size > 0) {
      await Promise.all([...this.jobs.values()].map((j) => j.promise));
    }
  }

  private async build(ep: CacheEpisode, job: { bytesDone: number }): Promise<void> {
    const { deps } = this;
    const work = join(deps.tmpDir, "podcasts");
    await mkdir(work, { recursive: true });
    await mkdir(deps.dir, { recursive: true });
    // Private, empty work directory for this job: ffmpeg never sees other downloads.
    const dir = await mkdtemp(join(work, "job-"));
    const part = join(dir, `${randomUUID()}.part`);
    try {
      const fs = await statfs(work).catch(() => null);
      const need = 64 * MB + (deps.headroomBytes ?? 1024 * MB);
      if (fs && fs.bavail * fs.bsize < need) {
        throw new CacheError("extract_failed");
      }
      const limits = { ...DEFAULT_DOWNLOAD_LIMITS, ...deps.downloadLimits };
      const res = await deps.fetch({
        url: ep.enclosureUrl,
        purpose: "extract",
        maxBytes: deps.maxEpisodeBytes,
        decode: false,
        totalTimeoutMs: limits.totalTimeoutMs,
        minBytesPerSec: limits.minBytesPerSec,
        throughputWindowMs: limits.throughputWindowMs,
      });
      if (res.status !== 200) {
        res.destroy();
        throw new CacheError("extract_failed");
      }
      res.body.on("data", (c: Buffer) => {
        job.bytesDone += c.length;
      });
      await pipeline(res.body, createWriteStream(part)).catch(() => {
        throw new CacheError("extract_failed");
      });
      const probe = await probeLocal(part, deps.tools, "video");
      if (!probe?.hasAudio) throw new CacheError("extract_failed");
      const out = await extractAudio(part, probe, dir, deps.tools);
      if (!out.ok)
        throw new CacheError(
          out.reason === "unsupported_audio_codec" ? out.reason : "extract_failed",
        );
      const final = join(deps.dir, `${this.base(ep)}.${out.ext}`);
      await rename(out.path, final);
      await this.evict(final);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async entries(): Promise<{ path: string; size: number; mtime: number }[]> {
    const names = await readdir(this.deps.dir).catch(() => [] as string[]);
    const out: { path: string; size: number; mtime: number }[] = [];
    for (const n of names) {
      if (!/\.(m4a|mp3)$/.test(n)) continue;
      const path = join(this.deps.dir, n);
      const s = await stat(path).catch(() => null);
      if (s?.isFile()) out.push({ path, size: s.size, mtime: s.mtimeMs });
    }
    return out;
  }

  /** Least-recently-used eviction down to the size cap; never evicts `keep`. */
  async evict(keep?: string): Promise<number> {
    const all = await this.entries();
    let total = all.reduce((a, e) => a + e.size, 0);
    let removed = 0;
    for (const e of all.sort((a, b) => a.mtime - b.mtime)) {
      if (total <= this.deps.maxBytes) break;
      if (e.path === keep) continue;
      await rm(e.path, { force: true });
      total -= e.size;
      removed++;
    }
    this.known = total;
    return removed;
  }

  /** Housekeeping: drop files idle for seven days, then enforce the size cap. */
  async housekeeping(): Promise<number> {
    const cutoff = this.deps.now() - CACHE_IDLE_MS;
    let removed = 0;
    for (const e of await this.entries()) {
      if (e.mtime < cutoff) {
        await rm(e.path, { force: true });
        removed++;
      }
    }
    return removed + (await this.evict());
  }

  /** Remove every cached file of an episode (podcast removal). */
  async removeEpisode(episodeId: string): Promise<void> {
    for (const n of await readdir(this.deps.dir).catch(() => [] as string[])) {
      if (n.startsWith(`${episodeId}-`)) await rm(join(this.deps.dir, n), { force: true });
    }
    await this.refreshSize();
  }

  /** Re-read the directory size (startup, after removals). The gauge reads the last known value. */
  async refreshSize(): Promise<void> {
    this.known = (await this.entries()).reduce((a, e) => a + e.size, 0);
  }

  /** Last known total bytes of the cache (sync, for the scrape-time gauge). */
  get bytes(): number {
    return this.known;
  }
}

class CacheError extends Error {
  constructor(readonly reason: string) {
    super(probeErrorText(reason));
  }
}
