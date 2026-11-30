import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function ffmpeg(args: string[], timeoutMs = 120_000): void {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-nostdin", ...args], { timeout: timeoutMs });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr?.toString()} ${r.error ?? ""}`);
}

export interface MusicFixtures {
  /** Relative key (under the library prefix) -> bytes. */
  files: Record<string, Buffer>;
  /** A different encoding of "Speak to Me" (new ETag), for re-upload tests. */
  reencoded: Buffer;
  corrupt: Buffer;
  coverJpg: Buffer;
  /** A tagged mp3 with the given title/album/artist (distinct bytes for distinct arguments). */
  tone(name: string, tags: Record<string, string>, seconds?: number): Buffer;
}

/** Tiny audio fixtures made with the local ffmpeg (nothing binary is committed). */
export function makeMusicFixtures(dir: string): MusicFixtures {
  mkdirSync(dir, { recursive: true });
  const f = (n: string) => join(dir, n);
  const read = (n: string) => readFileSync(f(n));
  ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=400x400", "-frames:v", "1", f("cover.jpg")]);
  ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=400x400", "-frames:v", "1", f("embedded.jpg")]);

  const meta = (tags: Record<string, string>) =>
    Object.entries(tags).flatMap(([k, v]) => ["-metadata", `${k}=${v}`]);
  let n = 0;
  /** `ext` picks the codec; `pic` embeds the picture (mp3 only). */
  const make = (
    ext: "mp3" | "flac" | "opus" | "m4a-alac",
    tags: Record<string, string>,
    seconds = 2,
    pic = false,
    stripTags = false,
  ): Buffer => {
    const name = `t${n++}.${ext === "m4a-alac" ? "m4a" : ext}`;
    const codec =
      ext === "mp3"
        ? ["-c:a", "libmp3lame", "-b:a", "32k", "-id3v2_version", "3"]
        : ext === "flac"
          ? ["-c:a", "flac"]
          : ext === "opus"
            ? ["-c:a", "libopus", "-b:a", "24k"]
            : ["-c:a", "alac"];
    ffmpeg([
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=48000:cl=mono",
      ...(pic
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
      String(seconds),
      ...(stripTags ? ["-map_metadata", "-1"] : []),
      ...codec,
      ...meta(tags),
      f(name),
    ]);
    return read(name);
  };

  const files: Record<string, Buffer> = {};
  const sotm = "Pink Floyd/1973 - The Dark Side of the Moon";
  const dsotm = ["Speak to Me", "Breathe", "On the Run"];
  dsotm.forEach((title, i) => {
    files[`${sotm}/0${i + 1} - ${title}.mp3`] = make(
      "mp3",
      {
        title,
        artist: "Pink Floyd",
        album: "The Dark Side of the Moon",
        track: `${i + 1}/${dsotm.length}`,
        date: "1973",
      },
      2 + i,
      i === 0,
    );
  });
  ["Airbag", "Paranoid Android"].forEach((title, i) => {
    files[`Radiohead/OK Computer/0${i + 1} ${title}.flac`] = make(
      "flac",
      {
        title,
        artist: "Radiohead",
        album: "OK Computer",
        tracknumber: String(i + 1),
        date: "1997-05-21",
      },
      2 + i,
    );
  });
  files["Radiohead/OK Computer/cover.jpg"] = read("cover.jpg");
  files["Beck/Two Discs/CD1/01 One.mp3"] = make(
    "mp3",
    { title: "One", artist: "Beck", album: "Two Discs", track: "1", disc: "1/2" },
    2,
  );
  files["Beck/Two Discs/CD1/02 Two.mp3"] = make(
    "mp3",
    { title: "Two", artist: "Beck", album: "Two Discs", track: "2", disc: "1/2" },
    3,
  );
  files["Beck/Two Discs/CD2/01 Three.mp3"] = make(
    "mp3",
    { title: "Three", artist: "Beck", album: "Two Discs", track: "1", disc: "2/2" },
    4,
  );
  ["Alpha", "Bravo", "Charlie"].forEach((who, i) => {
    files[`Various/Mix Tape/0${i + 1} ${who} Song.mp3`] = make(
      "mp3",
      {
        title: `${who} Song`,
        artist: who,
        album: "Mix Tape",
        track: String(i + 1),
        compilation: "1",
      },
      2 + i,
    );
  });
  files["Miles Davis/Feat Album/01 So What.mp3"] = make(
    "mp3",
    {
      title: "So What",
      artist: "Miles Davis",
      album: "Feat Album",
      albumartist: "Miles Davis",
      track: "1",
    },
    2,
  );
  files["Miles Davis/Feat Album/02 Blue.mp3"] = make(
    "mp3",
    {
      title: "Blue",
      artist: "Miles Davis feat. John Coltrane",
      album: "Feat Album",
      albumartist: "Miles Davis",
      track: "2",
    },
    3,
  );
  files["Untagged Artist/2001 - Plain Album/01 - First.mp3"] = make("mp3", {}, 2, false, true);
  files["Untagged Artist/2001 - Plain Album/02 - Second.mp3"] = make("mp3", {}, 3, false, true);
  files["Opus Artist/Opus Album/01 Opening.opus"] = make(
    "opus",
    { title: "Opening", artist: "Opus Artist", album: "Opus Album", track: "1" },
    2,
  );
  files["loose.mp3"] = make(
    "mp3",
    { title: "Loose Song", artist: "Loose Artist", album: "Loose Album" },
    2,
  );
  files["Lossless/Apple/01 alac.m4a"] = make("m4a-alac", { title: "Alac", artist: "Apple" }, 2);
  files["Books/book.m4b"] = make("mp3", { title: "Not music" }, 1);
  const corrupt = Buffer.from("this is not audio ".repeat(50));
  files["Broken/Corrupt/bad.mp3"] = corrupt;
  files["Broken/Corrupt/good.mp3"] = make(
    "mp3",
    { title: "Survivor", artist: "Broken", album: "Corrupt", track: "1" },
    2,
  );
  files["readme.txt"] = Buffer.from("hello");

  const reencoded = make(
    "mp3",
    {
      title: "Speak to Me",
      artist: "Pink Floyd",
      album: "The Dark Side of the Moon",
      track: "1/3",
      date: "1973",
    },
    5,
  );
  return {
    files,
    reencoded,
    corrupt,
    coverJpg: read("cover.jpg"),
    tone: (_name, tags, seconds = 2) => make("mp3", tags, seconds),
  };
}
