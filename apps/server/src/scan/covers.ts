import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { guardedInputCandidates, probeErrorText, runProcess } from "./probe.js";

export const FULL_WIDTH = 720;
export const THUMB_WIDTH = 240;
export const SIDECAR_MAX_BYTES = 10 * 1024 * 1024;
/**
 * Largest picture ffmpeg may decode (about 6300 x 6300). A small PNG or JPEG can declare huge
 * dimensions and make the decoder allocate gigabytes; ffmpeg's own default is effectively no limit.
 * It is a decoder option, so it goes before `-i` on every input.
 */
export const IMAGE_MAX_PIXELS = 40_000_000;
const PIXEL_CAP = ["-max_pixels", String(IMAGE_MAX_PIXELS)];

export type ArtSize = "full" | "thumb";

/** `<artDir>/<hh>/<hash>-<size>.jpg`, `hh` being the first two hex characters. */
export function artPath(artDir: string, hash: string, size: ArtSize): string {
  return join(artDir, hash.slice(0, 2), `${hash}-${size}.jpg`);
}

export const artFilesExist = (artDir: string, hash: string): boolean =>
  existsSync(artPath(artDir, hash, "full")) && existsSync(artPath(artDir, hash, "thumb"));

/** Width and height from the first SOF marker of a JPEG, or null if it is not one. Pure. */
export function jpegSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1] as number;
    if (marker === 0xff) {
      i++;
      continue;
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

export interface CoverSettings {
  ffmpegPath: string;
  timeoutMs: number;
  artDir: string;
  userAgent: string;
  /** Observe `sb_probe_duration_seconds{tool="ffmpeg"}`. */
  observe?: (seconds: number) => void;
}

export interface CoverResult {
  hash: string;
  width: number;
  height: number;
  source: "folder" | "embedded" | "caa" | "feed";
}

export type CoverInput =
  | { kind: "bytes"; bytes: Buffer; extension: string; source?: "folder" | "caa" | "feed" }
  | { kind: "url"; url: string; streamIndex: number };

/** JPEG, PNG or WebP by magic bytes. Anything else is never handed to ffmpeg. */
export function isImageBytes(b: Buffer): boolean {
  if (b.length < 12) return false;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return true;
  return b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP";
}

const scaleFilter = (w: number) => `scale=min(${w}\\,iw):-2,format=yuvj420p`;

/** Run ffmpeg into a JPEG. Null on success, otherwise why it failed (redacted ffmpeg stderr). */
async function ffmpegJpeg(s: CoverSettings, args: string[]): Promise<string | null> {
  const t0 = performance.now();
  const r = await runProcess({ file: s.ffmpegPath, args, timeoutMs: s.timeoutMs, maxStdout: 1024 });
  s.observe?.((performance.now() - t0) / 1000);
  if (r.timedOut) return "ffmpeg timed out";
  if (r.code !== 0) {
    const why = probeErrorText(r.stderr ?? "").trim();
    return `ffmpeg exited with ${r.code ?? "no code"}${why ? `: ${why}` : ""}`;
  }
  return null;
}

/**
 * Make the two JPEG sizes for a cover and write them under the art dir. Returns null when the
 * source is unreadable or not an image (not an error: the book simply has no cover). Never throws
 * for bad input; the message of an unexpected failure is returned through `onWarning`.
 */
export async function buildCover(
  s: CoverSettings,
  input: CoverInput,
  onWarning?: (message: string) => void,
): Promise<CoverResult | null> {
  const work = join(s.artDir, ".tmp");
  await mkdir(work, { recursive: true });
  const id = randomUUID();
  const src = input.kind === "bytes" ? join(work, `${id}-in${input.extension}`) : null;
  const full = join(work, `${id}-full.jpg`);
  const thumb = join(work, `${id}-thumb.jpg`);
  /** A real failure: say why (once), then give up on this cover. */
  const fail = (why: string): null => {
    onWarning?.(`cover extraction failed: ${why}`);
    return null;
  };
  try {
    // Input variants to try in order. Local image bytes have one. A URL gets the demuxer pinned
    // from its extension, then (for a mislabeled file) the other audio demuxers: never content
    // sniffing, so a playlist or concat text can not make ffmpeg open other inputs.
    const variants: string[][] = [];
    if (input.kind === "bytes" && src) {
      if (!isImageBytes(input.bytes)) return null;
      await writeFile(src, input.bytes);
      variants.push([
        ...PIXEL_CAP,
        "-protocol_whitelist",
        "file",
        "-f",
        "image2",
        "-i",
        src,
        "-map",
        "0:v:0",
      ]);
    } else if (input.kind === "url") {
      for (const guard of guardedInputCandidates(input.url)) {
        variants.push([
          "-user_agent",
          s.userAgent,
          ...PIXEL_CAP,
          ...guard,
          "-i",
          input.url,
          "-map",
          `0:${input.streamIndex}`,
        ]);
      }
    }
    if (variants.length === 0) return null;
    const base = ["-v", "error", "-nostdin", "-y"];
    let failure: string | null = "no input variant";
    for (const inputArgs of variants) {
      failure = await ffmpegJpeg(s, [
        ...base,
        ...inputArgs,
        "-frames:v",
        "1",
        "-an",
        "-vf",
        scaleFilter(FULL_WIDTH),
        "-q:v",
        "3",
        "-update",
        "1",
        full,
      ]);
      if (failure === null) break;
    }
    if (failure !== null) return fail(failure);
    const bytes = await readFile(full);
    const size = jpegSize(bytes);
    if (!size) return fail("ffmpeg produced no JPEG");
    const thumbFailure = await ffmpegJpeg(s, [
      ...base,
      ...PIXEL_CAP,
      "-protocol_whitelist",
      "file",
      "-f",
      "image2",
      "-i",
      full,
      "-frames:v",
      "1",
      "-vf",
      scaleFilter(THUMB_WIDTH),
      "-q:v",
      "4",
      "-update",
      "1",
      thumb,
    ]);
    if (thumbFailure !== null) return fail(`thumbnail: ${thumbFailure}`);
    const hash = createHash("sha256").update(bytes).digest("hex");
    await mkdir(join(s.artDir, hash.slice(0, 2)), { recursive: true });
    // Temp name in the same filesystem, then rename: readers never see a partial file.
    await rename(thumb, artPath(s.artDir, hash, "thumb"));
    await rename(full, artPath(s.artDir, hash, "full"));
    return {
      hash,
      width: size.width,
      height: size.height,
      source: input.kind === "bytes" ? (input.source ?? "folder") : "embedded",
    };
  } catch (err) {
    onWarning?.(
      `cover extraction failed: ${probeErrorText(err instanceof Error ? err.message : String(err))}`,
    );
    return null;
  } finally {
    await Promise.all([src, full, thumb].map((p) => (p ? rm(p, { force: true }) : undefined)));
  }
}
