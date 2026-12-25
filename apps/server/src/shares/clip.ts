/**
 * Cutting a clip (SHARES-SPEC 3). ffmpeg gets the same care as scanning and podcast extraction: a
 * pinned demuxer (`-f`), a protocol whitelist, `spawn` with an argument array (never a shell), a
 * timeout, and only ever an input this server chose: the store's own `probeInput` URL, or a file it
 * wrote itself. Re-encoding to AAC-LC is deliberate: exact cut points, one format that plays
 * everywhere, and no tags or cover from the source file.
 */

import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { ShareFailure } from "@soundbucket/api";
import { guardedInputCandidates, type RunResult, runProcess } from "../scan/probe.js";
import { type ProbeInput, probeInputFor, type Storage } from "../storage/storage.js";

export type ShareFailureCode = ShareFailure;

export const FADE_IN_MS = 150;
export const FADE_OUT_MS = 400;
/** A real 5 s clip is far bigger; anything smaller means ffmpeg found nothing to write. */
const MIN_OUTPUT_BYTES = 2048;

/** The object-store side a clip can be read from. */
export type ClipStore = Partial<Pick<Storage, "probeInput">> & {
  presignGet?: (key: string, ttl: number) => Promise<string>;
};

export type ClipSource =
  /** An object in a library's store, read through `probeInput` (S3 presigned URL or Drive loopback). */
  | {
      kind: "store";
      store: ClipStore;
      key: string;
      ttlSec: number;
      /** Extension (with the dot) that picks the pinned demuxer, when the key's own does not (`.mp4`). */
      extHint?: string;
    }
  /** A local file this server wrote; the caller pinned its demuxer. */
  | { kind: "file"; path: string; demuxer: string };

export interface ClipTools {
  ffmpegPath: string;
  /** Per ffmpeg run. */
  timeoutMs: number;
  userAgent?: string;
}

export type ClipResult = { ok: true; bytes: number } | { ok: false; failure: ShareFailureCode };

const sec = (ms: number) => (ms / 1000).toFixed(3);

/**
 * How long one ffmpeg run may take: the configured base, or a sixth of the clip's own length when that
 * is more (a two-hour clip gets 20 minutes), so a long clip on a slow CPU is not cut off mid-encode.
 */
export const clipTimeoutMs = (baseMs: number, clipMs: number): number =>
  Math.max(baseMs, Math.ceil(clipMs / 6));

/** Rough size of a finished clip: 128 kbit/s audio plus the container. */
export const estimateClipBytes = (clipMs: number): number => Math.ceil((clipMs / 1000) * 17_000);

export interface ClipFades {
  /** Default true. */
  fadeIn?: boolean;
  /** Default true. */
  fadeOut?: boolean;
}

/** The ffmpeg arguments. Pure, so a test can assert on them (no URL for a local input, no metadata). */
export function buildClipArgs(
  o: ClipFades & {
    /** `-protocol_whitelist` and `-f` (and anything else that is an input option). */
    inputGuard: string[];
    input: string;
    startMs: number;
    endMs: number;
    output: string;
  },
): string[] {
  const durMs = o.endMs - o.startMs;
  const fadeOutAt = Math.max(0, durMs - FADE_OUT_MS);
  const fades: string[] = [];
  if (o.fadeIn !== false) fades.push(`afade=t=in:st=0:d=${sec(FADE_IN_MS)}`);
  if (o.fadeOut !== false) fades.push(`afade=t=out:st=${sec(fadeOutAt)}:d=${sec(FADE_OUT_MS)}`);
  return [
    "-v",
    "error",
    "-nostdin",
    "-y",
    ...o.inputGuard,
    "-ss",
    sec(o.startMs),
    "-i",
    o.input,
    "-t",
    sec(durMs),
    "-map",
    "0:a:0",
    "-vn",
    "-sn",
    "-dn",
    "-map_metadata",
    "-1",
    "-map_chapters",
    "-1",
    ...(fades.length > 0 ? ["-af", fades.join(",")] : []),
    "-c:a",
    "aac",
    "-profile:a",
    "aac_low",
    "-b:a",
    "128k",
    "-ac",
    "2",
    "-ar",
    "44100",
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    o.output,
  ];
}

/** What went wrong, from ffmpeg's last words. The text is never shown to anyone. */
export function classifyFailure(r: Pick<RunResult, "stderr" | "timedOut">): ShareFailureCode {
  if (r.timedOut) return "build_failed";
  if (
    /Invalid data found|Decoder .* not found|matches no streams|does not contain any stream|Unsupported codec/i.test(
      r.stderr,
    )
  ) {
    return "unsupported_audio";
  }
  if (
    /HTTP error|Server returned|Connection refused|Connection timed out|Input\/output error|I\/O error|No such file/i.test(
      r.stderr,
    )
  ) {
    return "source_unavailable";
  }
  return "build_failed";
}

/**
 * Cut `[startMs, endMs)` of `source` (times relative to that file) into `outPath` (an `.m4a`). Writes to
 * a temporary name next to it and renames, so a partial file is never left under the final name.
 */
export async function buildClip(
  source: ClipSource,
  startMs: number,
  endMs: number,
  outPath: string,
  tools: ClipTools,
  fades: ClipFades = {},
): Promise<ClipResult> {
  await mkdir(dirname(outPath), { recursive: true });
  const tmp = `${outPath}.${randomUUID()}.tmp`;
  let input: ProbeInput | null = null;
  try {
    let candidates: { guard: string[]; input: string }[];
    if (source.kind === "file") {
      candidates = [
        {
          guard: ["-protocol_whitelist", "file", "-f", source.demuxer],
          input: source.path,
        },
      ];
    } else {
      try {
        input = await probeInputFor(source.store, source.key, source.ttlSec);
      } catch {
        return { ok: false, failure: "source_unavailable" };
      }
      const url = input.url;
      const ua = tools.userAgent ? ["-user_agent", tools.userAgent] : [];
      candidates = guardedInputCandidates(url, source.extHint ?? (input.ext || undefined)).map(
        (g) => ({
          guard: [...ua, ...g],
          input: url,
        }),
      );
      if (candidates.length === 0) return { ok: false, failure: "unsupported_audio" };
    }
    let last: RunResult | null = null;
    for (const c of candidates) {
      const r = await runProcess({
        file: tools.ffmpegPath,
        args: buildClipArgs({
          inputGuard: c.guard,
          input: c.input,
          startMs,
          endMs,
          output: tmp,
          ...fades,
        }),
        timeoutMs: clipTimeoutMs(tools.timeoutMs, endMs - startMs),
        maxStdout: 1024,
        cwd: dirname(outPath),
      });
      last = r;
      if (r.code === 0 && !r.timedOut) break;
      // Only a demuxer mismatch is worth another pinned format.
      if (r.timedOut || !r.stderr.includes("Invalid data found")) break;
    }
    if (last?.code !== 0 || last.timedOut) {
      return { ok: false, failure: last ? classifyFailure(last) : "build_failed" };
    }
    const size = (await stat(tmp).catch(() => null))?.size ?? 0;
    if (size < MIN_OUTPUT_BYTES) return { ok: false, failure: "build_failed" };
    await rename(tmp, outPath);
    return { ok: true, bytes: size };
  } finally {
    input?.release();
    await rm(tmp, { force: true });
  }
}

/** The signature of `buildClip` (tests swap it for a fake). */
export type BuildFn = typeof buildClip;
