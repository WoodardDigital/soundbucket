import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** At most this many ffmpeg processes at once. */
const MAX_PARALLEL = 4;
let running = 0;
const waiting: (() => void)[] = [];

async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL) await new Promise<void>((r) => waiting.push(r));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

function ffmpeg(args: string[], encoding: "buffer" | "utf8" = "utf8"): Promise<Buffer | string> {
  return slot(
    () =>
      new Promise((resolve, reject) => {
        execFile(
          "ffmpeg",
          ["-v", "error", "-nostdin", "-y", ...args],
          { encoding: encoding as "buffer", maxBuffer: 64 * 1024 * 1024 },
          (err, stdout, stderr) => {
            if (err)
              reject(new Error(`ffmpeg failed: ${String(stderr).slice(0, 500) || err.message}`));
            else resolve(stdout as Buffer | string);
          },
        );
      }),
  );
}

/** A stable, distinct colour (hex without `#`) per string. */
export function colourFor(seed: string): string {
  let h = 2166136261;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const hue = (h % 360) / 360;
  const f = (n: number) => {
    const k = (n + hue * 12) % 12;
    return Math.round(255 * (0.55 - 0.35 * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** A real 500x500 JPEG: a solid colour with a gradient so it is not degenerate. */
export async function makeJpeg(seed: string, size = 500): Promise<Buffer> {
  const c = colourFor(seed);
  return (await ffmpeg(
    [
      "-f",
      "lavfi",
      "-i",
      `color=c=0x${c}:s=${size}x${size}`,
      "-vf",
      "geq=r='r(X,Y)*(0.6+0.4*X/W)':g='g(X,Y)*(0.6+0.4*Y/H)':b='b(X,Y)'",
      "-frames:v",
      "1",
      "-q:v",
      "3",
      "-f",
      "mjpeg",
      "-",
    ],
    "buffer",
  )) as Buffer;
}

export interface Mp3Options {
  seconds: number;
  frequency?: number;
  /** ffmpeg `-metadata` pairs, written as ID3v2.4 (non-standard names become TXXX frames). */
  tags?: Record<string, string>;
  /** Embedded front cover. */
  cover?: Buffer;
}

/** A real MP3 (mono sine, 64 kbit/s CBR, 44.1 kHz) with optional ID3v2.4 tags and cover art. */
export async function makeMp3(o: Mp3Options): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "sbfakes-mp3-"));
  try {
    const out = join(dir, "out.mp3");
    const args = [
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${o.frequency ?? 440}:sample_rate=44100:duration=${o.seconds}`,
    ];
    if (o.cover) {
      const cover = join(dir, "cover.jpg");
      await writeFile(cover, o.cover);
      args.push("-i", cover, "-map", "0:a", "-map", "1:v", "-c:v", "copy");
      args.push("-metadata:s:v", "title=Cover", "-metadata:s:v", "comment=Cover (front)");
    }
    args.push(
      "-ac",
      "1",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "64k",
      "-id3v2_version",
      "4",
      "-write_id3v1",
      "0",
    );
    for (const [k, v] of Object.entries(o.tags ?? {})) args.push("-metadata", `${k}=${v}`);
    args.push(out);
    await ffmpeg(args);
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
