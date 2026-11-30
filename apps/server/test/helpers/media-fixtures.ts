import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function ffmpeg(args: string[], timeoutMs = 120_000): void {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-nostdin", ...args], { timeout: timeoutMs });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr?.toString()} ${r.error ?? ""}`);
}

export interface Fixtures {
  dir: string;
  /** 6 s m4b with three chapters, tags artist=Jane Austen. */
  m4b: Buffer;
  /** A 400x400 JPEG used as a sidecar cover. */
  coverJpg: Buffer;
  /** Three 2 s mp3 files (track 1..3) with tags; the first has an embedded picture. */
  parts: Buffer[];
  /** A 1 s mp3 with a title tag. */
  loose: Buffer;
  corrupt: Buffer;
  /** `n` distinct 1 s mp3 files. */
  distinct(n: number): Buffer[];
  /** A different 2 s mp3 (for "re-upload a changed file"). */
  changedPart: Buffer;
  /** A long-ish m4b of noise (moov at the end) to prove probing reads little. */
  big(): Buffer;
}

const META = `;FFMETADATA1
title=Pride and Prejudice
artist=Jane Austen
[CHAPTER]
TIMEBASE=1/1000
START=0
END=2000
title=Opening
[CHAPTER]
TIMEBASE=1/1000
START=2000
END=4000
title=Middle
[CHAPTER]
TIMEBASE=1/1000
START=4000
END=6000
title=End
`;

/** Tiny audio fixtures generated with the local ffmpeg at test setup (no binaries are committed). */
export function makeFixtures(dir: string): Fixtures {
  mkdirSync(dir, { recursive: true });
  const f = (n: string) => join(dir, n);
  writeFileSync(f("meta.txt"), META);
  ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=400x400", "-frames:v", "1", f("cover.jpg")]);
  ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=400x400", "-frames:v", "1", f("embedded.jpg")]);
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=22050:cl=mono",
    "-i",
    f("meta.txt"),
    "-map",
    "0:a",
    "-map_metadata",
    "1",
    "-t",
    "6",
    "-c:a",
    "aac",
    "-b:a",
    "32k",
    "-f",
    "ipod",
    f("book.m4b"),
  ]);
  const part = (i: number, withPic: boolean, name: string, extra: string[] = []) =>
    ffmpeg([
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=22050:cl=mono",
      ...(withPic
        ? [
            "-i",
            f("embedded.jpg"),
            "-map",
            "0:a",
            "-map",
            "1:v",
            "-c:v",
            "mjpeg",
            "-disposition:v",
            "attached_pic",
          ]
        : []),
      "-t",
      "2",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "32k",
      "-id3v2_version",
      "3",
      "-metadata",
      "album=The Colour of Magic",
      "-metadata",
      "artist=Terry Pratchett",
      "-metadata",
      "narrator=Nigel Planer",
      "-metadata",
      `track=${i}`,
      "-metadata",
      `title=Part ${i}`,
      ...extra,
      f(name),
    ]);
  part(1, true, "p1.mp3");
  part(2, false, "p2.mp3");
  part(3, false, "p3.mp3");
  part(2, false, "p2b.mp3", ["-metadata", "comment=changed"]);
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=22050:cl=mono",
    "-t",
    "1",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "32k",
    "-metadata",
    "title=Loose Book",
    f("loose.mp3"),
  ]);
  writeFileSync(f("corrupt.mp3"), Buffer.from("this is not audio ".repeat(50)));
  const read = (n: string) => readFileSync(f(n));
  let bigCache: Buffer | undefined;
  return {
    dir,
    m4b: read("book.m4b"),
    coverJpg: read("cover.jpg"),
    parts: [read("p1.mp3"), read("p2.mp3"), read("p3.mp3")],
    loose: read("loose.mp3"),
    corrupt: read("corrupt.mp3"),
    changedPart: read("p2b.mp3"),
    distinct(n) {
      return Array.from({ length: n }, (_, i) => {
        const name = `d${i}.mp3`;
        ffmpeg([
          "-f",
          "lavfi",
          "-i",
          "anullsrc=r=22050:cl=mono",
          "-t",
          "1",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "32k",
          "-metadata",
          `title=Distinct ${i}`,
          f(name),
        ]);
        return read(name);
      });
    },
    big() {
      if (!bigCache) {
        ffmpeg(
          [
            "-f",
            "lavfi",
            "-i",
            "anoisesrc=d=1500:c=white:r=22050",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-f",
            "ipod",
            f("big.m4b"),
          ],
          300_000,
        );
        bigCache = read("big.m4b");
      }
      return bigCache;
    },
  };
}
