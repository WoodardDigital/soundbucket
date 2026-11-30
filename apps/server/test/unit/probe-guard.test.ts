import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCover } from "../../src/scan/covers.js";
import {
  audioMagicOk,
  guardedInputArgs,
  probeUrl,
  runProcess,
  urlKeyExtension,
} from "../../src/scan/probe.js";
import { makeMusicFixtures } from "../helpers/music-fixtures.js";

const settings = { ffprobePath: "ffprobe", timeoutMs: 20_000, userAgent: "SoundBucket/test" };

let server: Server;
let base = "";
let dir = "";
let goodMp3: Buffer;
let flacFile: Buffer;
const hits: string[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "sb-pg-"));
  const fx = makeMusicFixtures(join(dir, "fx"));
  goodMp3 = fx.tone("g", { title: "T" }, 2);
  flacFile = fx.files["Radiohead/OK Computer/01 Airbag.flac"] as Buffer;
  server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0] as string;
    hits.push(path);
    if (path === "/evil.mp3" || path === "/evil.m4a" || path === "/noext") {
      // An HLS playlist: ffprobe picks the HLS demuxer from content/mime (not the name) and would
      // fetch the segment URL below. Object stores return whatever Content-Type the writer chose.
      res.setHeader("content-type", "application/vnd.apple.mpegurl");
      res.end(
        `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1,\n${base}/secret.ts\n#EXT-X-ENDLIST\n`,
      );
    } else if (path === "/good.mp3") {
      res.setHeader("content-length", String(goodMp3.length));
      res.end(goodMp3);
    } else if (path === "/mislabeled.mp3") {
      res.setHeader("content-length", String(flacFile.length));
      res.end(flacFile);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);
afterAll(async () => {
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

const secretHits = () => hits.filter((h) => h === "/secret.ts").length;

describe("guarded ffprobe input", () => {
  it("pins the demuxer from the extension and whitelists only the presigned scheme", () => {
    expect(urlKeyExtension("https://b.example/bucket/a/B%20c.MP3?X-Amz-Signature=1")).toBe(".mp3");
    expect(urlKeyExtension("https://b.example/bucket/a/noext?x=1.mp3")).toBe("");
    expect(guardedInputArgs("https://h/k/a.mp3?s=1")).toEqual([
      "-protocol_whitelist",
      "https,tls,tcp",
      "-f",
      "mp3",
    ]);
    expect(guardedInputArgs("http://h/k/a.m4b")).toEqual([
      "-protocol_whitelist",
      "http,tcp",
      "-f",
      "mov,mp4,m4a,3gp,3g2,mj2",
    ]);
    expect(guardedInputArgs("https://h/k/a.opus")?.slice(-1)).toEqual(["ogg"]);
    expect(guardedInputArgs("https://h/k/a.txt")).toBeNull();
    expect(guardedInputArgs("file:///etc/passwd.mp3")).toBeNull();
    expect(guardedInputArgs("https://h/staging/x", ".flac")?.slice(-1)).toEqual(["flac"]);
  });

  it("checks magic bytes against the claimed container", () => {
    const hls = Buffer.from("#EXTM3U\n#EXTINF:1,\nhttp://x/y\n");
    for (const ext of [".mp3", ".aac", ".flac", ".ogg", ".opus", ".oga", ".wav", ".m4a", ".m4b"]) {
      expect(audioMagicOk(ext, hls)).toBe(false);
      expect(audioMagicOk(ext, Buffer.alloc(0))).toBe(false);
    }
    expect(audioMagicOk(".mp3", Buffer.from("ID3\x03\x00"))).toBe(true);
    expect(audioMagicOk(".mp3", Buffer.from([0xff, 0xfb, 0x90]))).toBe(true);
    expect(audioMagicOk(".aac", Buffer.from([0xff, 0xf1, 0x50]))).toBe(true);
    expect(audioMagicOk(".flac", Buffer.from("fLaC\0\0"))).toBe(true);
    expect(audioMagicOk(".ogg", Buffer.from("OggS\0"))).toBe(true);
    expect(audioMagicOk(".wav", Buffer.from("RIFF\0\0\0\0WAVEfmt "))).toBe(true);
    expect(audioMagicOk(".m4a", Buffer.from("\0\0\0\x18ftypM4A "))).toBe(true);
    expect(audioMagicOk(".xyz", Buffer.from("ID3"))).toBe(false);
  });

  it("control: an unguarded ffprobe follows the playlist (so the payload is a real attack)", async () => {
    hits.length = 0;
    const r = await runProcess({
      file: "ffprobe",
      args: ["-v", "error", "-of", "json", "-show_format", `${base}/evil.mp3`],
      timeoutMs: 20_000,
    });
    expect(secretHits(), r.stderr).toBeGreaterThan(0);
  });

  it("an HLS playlist named .mp3 or .m4a is refused and nothing else is requested", async () => {
    for (const name of ["evil.mp3", "evil.m4a"]) {
      hits.length = 0;
      const out = await probeUrl(`${base}/${name}`, settings);
      expect(out.ok, JSON.stringify(out)).toBe(false);
      expect(secretHits()).toBe(0);
      expect(hits.every((h) => h === `/${name}`)).toBe(true);
    }
  });

  it("an extension that cannot be pinned is refused without any request", async () => {
    hits.length = 0;
    const out = await probeUrl(`${base}/noext`, settings);
    expect(out).toMatchObject({ ok: false });
    expect(hits).toEqual([]);
    // ...unless the caller supplies the validated extension, and then the demuxer is still pinned.
    const pinned = await probeUrl(`${base}/noext`, settings, ".mp3");
    expect(pinned.ok).toBe(false);
    expect(secretHits()).toBe(0);
  });

  it("a real mp3 still probes (existing book and music scanning keep working)", async () => {
    const out = await probeUrl(`${base}/good.mp3?X-Amz-Signature=abc`, settings);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.result.codec).toBe("mp3");
      expect(out.result.durationMs).toBeGreaterThan(1000);
    }
  });

  it("a stored file with the wrong extension (FLAC named .mp3) still probes via another pinned demuxer", async () => {
    const out = await probeUrl(`${base}/mislabeled.mp3`, settings);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.result.codec).toBe("flac");
    // an explicit extension (uploads) is one pinned attempt only: no fallback
    expect((await probeUrl(`${base}/mislabeled.mp3`, settings, ".mp3")).ok).toBe(false);
  });

  it("the cover url branch is guarded too", async () => {
    const artDir = join(dir, "art");
    const cs = { ffmpegPath: "ffmpeg", timeoutMs: 20_000, artDir, userAgent: "SoundBucket/test" };
    hits.length = 0;
    expect(
      await buildCover(cs, { kind: "url", url: `${base}/evil.mp3`, streamIndex: 0 }),
    ).toBeNull();
    expect(secretHits()).toBe(0);
    hits.length = 0;
    expect(await buildCover(cs, { kind: "url", url: `${base}/noext`, streamIndex: 0 })).toBeNull();
    expect(hits).toEqual([]);
  });
});
