import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { ShareOut } from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CombinedRegistry } from "../../src/drive/runtime.js";
import { BuildBusyError, ClipQueue } from "../../src/shares/builder.js";
import {
  buildClip,
  buildClipArgs,
  classifyFailure,
  clipTimeoutMs,
  estimateClipBytes,
  FADE_IN_MS,
  FADE_OUT_MS,
} from "../../src/shares/clip.js";
import { planBookRange, validateRange } from "../../src/shares/range.js";
import { shareStoreFor } from "../../src/shares/store.js";
import { S3StoreRegistry } from "../../src/storage/registry.js";
import { probeInputFor } from "../../src/storage/storage.js";
import { type MediaEnv, makeMediaEnv } from "../helpers/media-env.js";
import { seedAlbum } from "../helpers/music-seed-http.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const caps = { maxMusicMs: 60_000, maxSpokenMs: 300_000 };

describe("clip arguments", () => {
  const args = buildClipArgs({
    inputGuard: ["-protocol_whitelist", "https,tls,tcp", "-f", "mp3"],
    input: "https://bucket.test/a.mp3?sig=1",
    startMs: 12_500,
    endMs: 42_500,
    output: "/x/out.tmp",
  });

  it("pins the demuxer and the protocols, and cuts before the input", () => {
    const at = (a: string) => args.indexOf(a);
    expect(args.slice(at("-protocol_whitelist"), at("-protocol_whitelist") + 4)).toEqual([
      "-protocol_whitelist",
      "https,tls,tcp",
      "-f",
      "mp3",
    ]);
    // -ss (an input option) precedes -i, -t follows it
    expect(at("-ss")).toBeLessThan(at("-i"));
    expect(args[at("-ss") + 1]).toBe("12.500");
    expect(at("-protocol_whitelist")).toBeLessThan(at("-i"));
    expect(at("-f")).toBeLessThan(at("-i"));
    expect(args[at("-t") + 1]).toBe("30.000");
    expect(at("-t")).toBeGreaterThan(at("-i"));
    expect(args[at("-i") + 1]).toBe("https://bucket.test/a.mp3?sig=1");
    expect(args.filter((a) => a === "-i")).toHaveLength(1);
  });

  it("drops metadata, cover and chapters, and re-encodes to AAC-LC 128k stereo 44.1k m4a", () => {
    const pair = (k: string, v: string) => {
      const i = args.indexOf(k);
      expect(args[i + 1], k).toBe(v);
    };
    pair("-map", "0:a:0");
    pair("-map_metadata", "-1");
    pair("-map_chapters", "-1");
    pair("-c:a", "aac");
    pair("-profile:a", "aac_low");
    pair("-b:a", "128k");
    pair("-ac", "2");
    pair("-ar", "44100");
    pair("-movflags", "+faststart");
    for (const f of ["-vn", "-sn", "-dn", "-nostdin"]) expect(args).toContain(f);
    // the muxer is named, since the temporary file has no useful extension
    expect(args.slice(-3)).toEqual(["-f", "mp4", "/x/out.tmp"]);
    expect(args).not.toContain("-c:a copy");
  });

  it("fades in 150 ms and out 400 ms, ending at the end of the clip", () => {
    expect(FADE_IN_MS).toBe(150);
    expect(FADE_OUT_MS).toBe(400);
    const af = args[args.indexOf("-af") + 1];
    expect(af).toBe("afade=t=in:st=0:d=0.150,afade=t=out:st=29.600:d=0.400");
  });

  it("can skip either fade, or both (a whole song), and still never adds an audio filter it does not need", () => {
    const af = (o: { fadeIn?: boolean; fadeOut?: boolean }) => {
      const a = buildClipArgs({
        inputGuard: [],
        input: "x",
        startMs: 0,
        endMs: 30_000,
        output: "/x/out.tmp",
        ...o,
      });
      return a.includes("-af") ? a[a.indexOf("-af") + 1] : null;
    };
    expect(af({})).toBe("afade=t=in:st=0:d=0.150,afade=t=out:st=29.600:d=0.400");
    expect(af({ fadeIn: true, fadeOut: true })).toBe(af({}));
    expect(af({ fadeIn: false })).toBe("afade=t=out:st=29.600:d=0.400");
    expect(af({ fadeOut: false })).toBe("afade=t=in:st=0:d=0.150");
    expect(af({ fadeIn: false, fadeOut: false })).toBeNull();
    // everything else is the same with or without fades
    const plain = buildClipArgs({
      inputGuard: ["-f", "mp3"],
      input: "x",
      startMs: 0,
      endMs: 30_000,
      output: "/x/out.tmp",
      fadeIn: false,
      fadeOut: false,
    });
    expect(plain).toContain("-map_metadata");
    expect(plain.slice(-3)).toEqual(["-f", "mp4", "/x/out.tmp"]);
  });

  it("hands a local file only the file protocol", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-clip-args-"));
    try {
      const file = join(dir, "in.mp3");
      writeFileSync(file, "x");
      // not ffmpeg: a stub that records its arguments proves what a file source is run with
      const stub = join(dir, "stub.sh");
      writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\nexit 1\n`, {
        mode: 0o755,
      });
      const r = await buildClip(
        { kind: "file", path: file, demuxer: "mp3" },
        0,
        6000,
        join(dir, "out", "c.m4a"),
        { ffmpegPath: stub, timeoutMs: 10_000 },
      );
      expect(r).toEqual({ ok: false, failure: "build_failed" });
      const argv = readFileSync(join(dir, "argv"), "utf8").trim().split("\n");
      expect(
        argv.slice(argv.indexOf("-protocol_whitelist"), argv.indexOf("-protocol_whitelist") + 4),
      ).toEqual(["-protocol_whitelist", "file", "-f", "mp3"]);
      expect(argv[argv.indexOf("-i") + 1]).toBe(file);
      expect(argv.join(" ")).not.toMatch(/https?:/);
      // a failed build leaves no partial file behind
      expect(readdirSync(join(dir, "out"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sorts ffmpeg's last words into the failure codes", () => {
    const f = (stderr: string, timedOut = false) => classifyFailure({ stderr, timedOut });
    expect(f("x.mp3: Invalid data found when processing input")).toBe("unsupported_audio");
    expect(f("Stream map '0:a:0' matches no streams.")).toBe("unsupported_audio");
    expect(f("Server returned 404 Not Found")).toBe("source_unavailable");
    expect(f("Connection refused")).toBe("source_unavailable");
    expect(f("something odd")).toBe("build_failed");
    expect(f("Invalid data found", true)).toBe("build_failed");
  });

  it("gives a long clip more time to encode, and never less than the base", () => {
    expect(clipTimeoutMs(120_000, 60_000)).toBe(120_000);
    expect(clipTimeoutMs(120_000, 600_000)).toBe(120_000);
    // Two hours of audio: 20 minutes.
    expect(clipTimeoutMs(120_000, 7_200_000)).toBe(1_200_000);
  });

  it("estimates a clip at a little over 128 kbit/s", () => {
    expect(estimateClipBytes(60_000)).toBe(1_020_000);
    expect(estimateClipBytes(7_200_000)).toBe(122_400_000);
  });
});

describe("range rules", () => {
  it("plans a book range inside the file that holds the start", () => {
    const files = [
      { id: "a", key: "a", offsetMs: 0, durationMs: 600_000 },
      { id: "b", key: "b", offsetMs: 600_000, durationMs: 600_000 },
    ];
    expect(planBookRange(files, 1_200_000, 10_000, 40_000)).toMatchObject({
      relStartMs: 10_000,
      relEndMs: 40_000,
      startMs: 10_000,
      endMs: 40_000,
    });
    const crossing = planBookRange(files, 1_200_000, 580_000, 650_000);
    expect(crossing).toMatchObject({ startMs: 580_000, endMs: 600_000 });
    expect(crossing?.file.id).toBe("a");
    expect(planBookRange(files, 1_200_000, 595_000, 650_000)).toMatchObject({ endMs: 600_000 }); // exactly 5 s left
    expect(planBookRange(files, 1_200_000, 595_001, 650_000)).toBeNull();
    expect(planBookRange(files, 1_200_000, 599_000, 650_000)).toBeNull();
    const inB = planBookRange(files, 1_200_000, 610_000, 700_000);
    expect(inB).toMatchObject({ relStartMs: 10_000, relEndMs: 100_000 });
    expect(inB?.file.id).toBe("b");
    // an unprobed duration falls back to the item's
    expect(
      planBookRange([{ id: "a", key: "a", offsetMs: 0, durationMs: 0 }], 90_000, 0, 60_000),
    ).toMatchObject({ endMs: 60_000 });
  });

  it("ends a file at its own duration when that is shorter than the gap to the next file", () => {
    const files = [
      { id: "a", key: "a", offsetMs: 0, durationMs: 300_000 },
      { id: "b", key: "b", offsetMs: 600_000, durationMs: 300_000 },
    ];
    // 310 s is past the real end of file a (300 s): nothing to cut
    expect(planBookRange(files, 900_000, 310_000, 360_000)).toBeNull();
    expect(planBookRange(files, 900_000, 290_000, 360_000)).toMatchObject({
      endMs: 300_000,
      relEndMs: 300_000,
    });
    expect(planBookRange(files, 900_000, 250_000, 280_000)).toMatchObject({ endMs: 280_000 });
  });

  it("knows the caps of each kind", () => {
    expect(() => validateRange("track", 300_000, 0, 61_000, caps)).toThrow(/up to 60 seconds/);
    expect(validateRange("episode", null, 0, 300_000, caps)).toEqual({
      startMs: 0,
      endMs: 300_000,
    });
    expect(() => validateRange("book", 9e6, 0, 300_001, caps)).toThrow();
  });
});

describe("the build queue", () => {
  it("runs two at a time, queues twenty, and refuses more", async () => {
    const q = new ClipQueue();
    const gates: (() => void)[] = [];
    let running = 0;
    let peak = 0;
    const job = () => async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise<void>((r) => gates.push(r));
      running--;
    };
    const all: Promise<void>[] = [];
    for (let i = 0; i < 22; i++) all.push(q.run(`s${i}`, job()));
    await new Promise((r) => setImmediate(r));
    expect(running).toBe(2);
    expect(q.accepts("new")).toBe(false);
    expect(() => q.run("s22", job())).toThrow(BuildBusyError);
    // a share that is already queued can still be joined
    expect(q.accepts("s21")).toBe(true);
    expect(q.run("s21", job())).toBe(all[21]);
    // finishing one lets the next start; never more than two together
    while (q.size > 0) {
      gates.shift()?.();
      await new Promise((r) => setImmediate(r));
    }
    await Promise.all(all);
    expect(peak).toBe(2);
    expect(q.accepts("again")).toBe(true);
  });

  it("lets one enclosure download run at a time, so a slot stays free for stored sources", async () => {
    const q = new ClipQueue();
    const log: string[] = [];
    const gates = new Map<string, () => void>();
    const job = (name: string) => async () => {
      log.push(`start ${name}`);
      await new Promise<void>((r) => gates.set(name, r));
      log.push(`end ${name}`);
    };
    const tick = () => new Promise((r) => setImmediate(r));
    const all = [
      q.run("h1", job("h1"), true),
      q.run("h2", job("h2"), true),
      q.run("h3", job("h3"), true),
    ];
    await tick();
    expect(log).toEqual(["start h1"]); // the second download waits without taking the free slot
    const light = q.run("l1", job("l1"));
    await tick();
    expect(log).toEqual(["start h1", "start l1"]);
    gates.get("h1")?.();
    await tick();
    expect(log).toContain("start h2");
    expect(log).not.toContain("start h3");
    for (const n of ["l1", "h2"]) gates.get(n)?.();
    await tick();
    gates.get("h3")?.();
    await Promise.all([...all, light]);
    expect(log.filter((l) => l.startsWith("start"))).toHaveLength(4);
  });

  it("builds one share once: a second caller awaits the first", async () => {
    const q = new ClipQueue();
    let calls = 0;
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const a = q.run("same", async () => {
      calls++;
      await gate;
    });
    const b = q.run("same", async () => {
      calls++;
    });
    expect(b).toBe(a);
    release();
    await a;
    expect(calls).toBe(1);
    expect(q.has("same")).toBe(false);
  });
});

describe("the store of a library (the wiring app.ts uses)", () => {
  const libs = {
    get: (id: string) =>
      ({
        media: { bucket: null, storageType: "s3" },
        other: { bucket: "other-bucket", storageType: "s3" },
        drive: { bucket: null, storageType: "gdrive" },
      })[id] as never,
  };
  const s3 = new S3StoreRegistry({
    client: new S3Client({
      region: "us-east-1",
      endpoint: "http://127.0.0.1:9",
      forcePathStyle: true,
      credentials: { accessKeyId: "k", secretAccessKey: "s" },
    }),
    mediaBucket: "media-bucket",
    readOnly: true,
    isAllowedBucket: (b) => b === "other-bucket",
  });

  it("reads each library from its own bucket, through the store's probe input", async () => {
    const storeFor = shareStoreFor(libs, new CombinedRegistry(s3, null));
    const a = await probeInputFor(storeFor("media"), "music/a.mp3", 60);
    expect(a.url).toMatch(/^http:\/\/127\.0\.0\.1:9\/media-bucket\/music\/a\.mp3\?/);
    const b = await probeInputFor(storeFor("other"), "x/b.flac", 60);
    expect(b.url).toMatch(/\/other-bucket\/x\/b\.flac\?/);
    // an unknown library is the media bucket, as for the stream routes
    expect((await probeInputFor(storeFor("gone"), "k.mp3", 60)).url).toContain("/media-bucket/");
  });

  it("hands a Drive library to the Drive runtime, and refuses when Drive is off", async () => {
    const drive = {
      probeInput: async () => ({
        url: "http://127.0.0.1:1/p/t/file.mp3",
        ext: ".mp3",
        release() {},
      }),
    };
    const asked: string[] = [];
    const on = shareStoreFor(
      libs,
      new CombinedRegistry(s3, {
        storageFor: (id: string) => {
          asked.push(id);
          return drive as never;
        },
      }),
    );
    expect((await probeInputFor(on("drive"), "show/ep.mp3", 60)).url).toContain("/p/t/");
    expect(asked).toEqual(["drive"]);
    const off = shareStoreFor(libs, new CombinedRegistry(s3, null));
    expect(() => off("drive")).toThrow(/Google Drive is turned off/);
  });
});

describe.skipIf(!hasFfmpeg)("real ffmpeg", () => {
  let dir: string;
  let srv: Server;
  let base: string;
  let mp3: Buffer;
  const probe = (file: string) => {
    const r = spawnSync(
      "ffprobe",
      ["-v", "error", "-of", "json", "-show_format", "-show_streams", file],
      { encoding: "utf8" },
    );
    return JSON.parse(r.stdout) as {
      streams: {
        codec_name: string;
        codec_type: string;
        profile?: string;
        channels: number;
        sample_rate: string;
      }[];
      format: { format_name: string; duration: string; tags?: Record<string, string> };
    };
  };
  const requests: string[] = [];
  let env: MediaEnv | undefined;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sb-clip-real-"));
    const src = join(dir, "src.mp3");
    const made = spawnSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=30",
        "-metadata",
        "title=Secret Title",
        "-metadata",
        "artist=Secret Artist",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "64k",
        src,
      ],
      { encoding: "utf8" },
    );
    expect(made.status, made.stderr).toBe(0);
    mp3 = readFileSync(src);
    srv = createServer((req, res) => {
      requests.push(req.url ?? "");
      res.writeHead(200, { "content-type": "audio/mpeg", "content-length": mp3.length });
      res.end(mp3);
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((r) => srv.close(r));
    rmSync(dir, { recursive: true, force: true });
  });
  afterEach(async () => {
    await env?.cleanup();
    env = undefined;
  });

  const tools = { ffmpegPath: "ffmpeg", timeoutMs: 60_000 };

  it("cuts an AAC-LC m4a of the right length from an object URL, with no tags", async () => {
    const store = { presignGet: async (key: string) => `${base}/${key}` };
    const out = join(dir, "clips", "a.m4a");
    const r = await buildClip(
      { kind: "store", store, key: "music/a.mp3", ttlSec: 60 },
      4000,
      14_000,
      out,
      tools,
    );
    expect(r.ok).toBe(true);
    const p = probe(out);
    expect(p.streams).toHaveLength(1);
    expect(p.streams[0]).toMatchObject({
      codec_name: "aac",
      profile: "LC",
      channels: 2,
      sample_rate: "44100",
    });
    expect(p.format.format_name).toContain("mp4");
    expect(Math.abs(Number(p.format.duration) - 10)).toBeLessThan(0.2);
    expect(JSON.stringify(p.format.tags ?? {})).not.toMatch(/Secret/);
    expect(readdirSync(join(dir, "clips"))).toEqual(["a.m4a"]);
  });

  it("cuts a local file with the pinned demuxer", async () => {
    const file = join(dir, "local.mp3");
    writeFileSync(file, mp3);
    const out = join(dir, "clips", "b.m4a");
    const r = await buildClip({ kind: "file", path: file, demuxer: "mp3" }, 0, 6000, out, tools);
    expect(r.ok).toBe(true);
    expect(Math.abs(Number(probe(out).format.duration) - 6)).toBeLessThan(0.2);
  });

  it("refuses a file that is not what its extension says, and a URL it cannot pin", async () => {
    const bad = join(dir, "bad.mp3");
    writeFileSync(bad, Buffer.alloc(5000, 1));
    const r = await buildClip(
      { kind: "file", path: bad, demuxer: "mp3" },
      0,
      6000,
      join(dir, "clips", "c.m4a"),
      tools,
    );
    expect(r).toEqual({ ok: false, failure: "unsupported_audio" });
    const store = { presignGet: async (key: string) => `${base}/${key}` };
    const noExt = await buildClip(
      { kind: "store", store, key: "music/no-extension", ttlSec: 60 },
      0,
      6000,
      join(dir, "clips", "d.m4a"),
      tools,
    );
    expect(noExt).toEqual({ ok: false, failure: "unsupported_audio" });
    // an unreachable store is "source unavailable"
    const dead = await buildClip(
      {
        kind: "store",
        store: { presignGet: async () => "http://127.0.0.1:9/x.mp3" },
        key: "a.mp3",
        ttlSec: 60,
      },
      0,
      6000,
      join(dir, "clips", "e.m4a"),
      tools,
    );
    expect(dead).toEqual({ ok: false, failure: "source_unavailable" });
    expect(readdirSync(join(dir, "clips")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("cuts the sound of a video copy (.mp4) once the mp4 demuxer is pinned", async () => {
    const mp4 = join(dir, "video.mp4");
    const made = spawnSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=64x64:r=10:d=12",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=330:duration=12",
        "-c:v",
        "mpeg4",
        "-c:a",
        "aac",
        "-shortest",
        "-movflags",
        "+faststart",
        mp4,
      ],
      { encoding: "utf8" },
    );
    expect(made.status, made.stderr).toBe(0);
    const body = readFileSync(mp4);
    // Like a real object store: Range is honoured, so ffmpeg can seek whatever its version does.
    const vsrv = createServer((req, res) => {
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      if (!m) {
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": body.length,
          "accept-ranges": "bytes",
        });
        res.end(body);
        return;
      }
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
      if (start >= body.length) {
        res.writeHead(416, { "content-range": `bytes */${body.length}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        "content-type": "video/mp4",
        "content-length": end - start + 1,
        "content-range": `bytes ${start}-${end}/${body.length}`,
        "accept-ranges": "bytes",
      });
      res.end(body.subarray(start, end + 1));
    });
    await new Promise<void>((r) => vsrv.listen(0, "127.0.0.1", r));
    const vbase = `http://127.0.0.1:${(vsrv.address() as AddressInfo).port}`;
    try {
      const store = { presignGet: async (key: string) => `${vbase}/${key}` };
      const out = join(dir, "clips", "v.m4a");
      // the real argument builder with a .mp4 key: without the hint nothing can be pinned
      const plain = await buildClip(
        { kind: "store", store, key: "pods/show/ep.mp4", ttlSec: 60 },
        1000,
        7000,
        out,
        tools,
      );
      expect(plain).toEqual({ ok: false, failure: "unsupported_audio" });
      const r = await buildClip(
        { kind: "store", store, key: "pods/show/ep.mp4", ttlSec: 60, extHint: ".m4a" },
        1000,
        7000,
        out,
        tools,
      );
      expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
      const p = probe(out);
      expect(p.streams.map((s) => s.codec_type)).toEqual(["audio"]); // the picture is dropped
      expect(p.streams[0]?.codec_name).toBe("aac");
      expect(Math.abs(Number(p.format.duration) - 6)).toBeLessThan(0.2);
    } finally {
      await new Promise((r) => vsrv.close(r));
    }
  });

  it("makes a link end to end: create, public page, clip bytes of the right length", async () => {
    mkdirSync(join(dir, "shares"), { recursive: true });
    const x = makeMediaEnv({
      shares: { config: { dir: join(dir, "shares-e2e") } },
      store: {
        presignGet: async (key: string) => `${base}/${key}`,
        getObject: async () => {
          throw new Error("not used");
        },
      },
    });
    env = x;
    await x.addUser("admin", { admin: true });
    const lib = x.svc.libraries.create({ name: "Music", kind: "music", prefix: "music/" });
    const u = await x.addUser("listener");
    x.svc.libraries.setGrant({ libraryId: lib.id, userId: u.id, role: "listener" });
    const album = seedAlbum(x, {
      libraryId: lib.id,
      title: "A",
      albumArtist: "B",
      tracks: [{ title: "Tone", durationMs: 30_000 }],
    });
    const cookie = await x.cookieFor(u);
    const created = await x.api.post(
      "/api/shares",
      { kind: "track", id: album.trackIds[0], startMs: 5000, endMs: 20_000 },
      { cookie },
    );
    expect(created.statusCode, created.body).toBe(201);
    const share = ShareOut.parse(created.json());
    expect(share.state).toBe("ready");
    const audio = await x.api.get(`${share.path}/audio`);
    expect(audio.statusCode).toBe(200);
    const file = join(dir, "e2e.m4a");
    writeFileSync(file, audio.rawPayload);
    const p = probe(file);
    expect(p.streams[0]?.codec_name).toBe("aac");
    expect(Math.abs(Number(p.format.duration) - 15)).toBeLessThan(0.2);
    expect(requests.some((r) => r.includes("music/"))).toBe(true);
    // a Range request gets a slice of the same file
    const part = await x.api.get(`${share.path}/audio`, { headers: { range: "bytes=0-99" } });
    expect(part.statusCode).toBe(206);
    expect(part.rawPayload).toEqual(audio.rawPayload.subarray(0, 100));
  });

  it("makes a playlist link end to end: a capped song fades out, a whole song does not", async () => {
    const x = makeMediaEnv({
      shares: { config: { dir: join(dir, "shares-pl"), maxMusicSeconds: 10 } },
      store: {
        presignGet: async (key: string) => `${base}/${key}`,
        getObject: async () => {
          throw new Error("not used");
        },
      },
    });
    env = x;
    await x.addUser("admin", { admin: true });
    const lib = x.svc.libraries.create({ name: "Music", kind: "music", prefix: "music/" });
    const u = await x.addUser("listener");
    x.svc.libraries.setGrant({ libraryId: lib.id, userId: u.id, role: "listener" });
    const album = seedAlbum(x, {
      libraryId: lib.id,
      title: "A",
      albumArtist: "B",
      // the file is 30 s long; the second song is "8 s" (the whole of it is shared)
      tracks: [
        { title: "Long", durationMs: 30_000 },
        { title: "Short", durationMs: 8000 },
      ],
    });
    const cookie = await x.cookieFor(u);
    const requestsBefore = requests.length;
    const made = await x.api.post(
      "/api/playlists",
      { name: "Tones", trackIds: album.trackIds },
      { cookie },
    );
    const created = await x.api.post(
      "/api/shares",
      { kind: "playlist", id: (made.json() as { id: string }).id },
      { cookie },
    );
    expect(created.statusCode, created.body).toBe(201);
    const share = ShareOut.parse(created.json());
    expect(share).toMatchObject({ trackCount: 2, endMs: 18_000, state: "ready" });
    // nothing is cut until a song is played
    expect(requests.length).toBe(requestsBefore);
    const tail = (file: string, from: number) => {
      const r = spawnSync(
        "ffmpeg",
        ["-v", "info", "-ss", String(from), "-i", file, "-af", "volumedetect", "-f", "null", "-"],
        { encoding: "utf8" },
      );
      const m = /max_volume: (-?[\d.]+) dB/.exec(r.stderr);
      return m ? Number(m[1]) : Number.NaN;
    };
    const out: Record<number, { file: string; duration: number }> = {};
    for (const i of [0, 1]) {
      const r = await x.api.get(`${share.path}/audio/${i}`);
      expect(r.statusCode).toBe(200);
      const file = join(dir, `pl-${i}.m4a`);
      writeFileSync(file, r.rawPayload);
      const p = probe(file);
      expect(p.streams[0]?.codec_name).toBe("aac");
      out[i] = { file, duration: Number(p.format.duration) };
    }
    expect(Math.abs((out[0]?.duration ?? 0) - 10)).toBeLessThan(0.2);
    expect(Math.abs((out[1]?.duration ?? 0) - 8)).toBeLessThan(0.2);
    // the last 100 ms: faded out at the cap, full level when the whole song plays
    const capped = tail(out[0]?.file as string, 9.9);
    const whole = tail(out[1]?.file as string, 7.9);
    expect(capped).toBeLessThan(whole - 6);
    // and the start of a song is not faded in
    const start = spawnSync(
      "ffmpeg",
      [
        "-v",
        "info",
        "-t",
        "0.05",
        "-i",
        out[1]?.file as string,
        "-af",
        "volumedetect",
        "-f",
        "null",
        "-",
      ],
      { encoding: "utf8" },
    );
    const startDb = Number(/max_volume: (-?[\d.]+) dB/.exec(start.stderr)?.[1]);
    expect(startDb).toBeGreaterThan(whole - 3);
  });
});
