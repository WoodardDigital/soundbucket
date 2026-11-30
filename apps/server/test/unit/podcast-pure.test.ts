import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/config.js";
import { mapResults, normaliseTerm } from "../../src/podcasts/discover.js";
import { feedUrlHash, normaliseFeedUrl, sourceKeyOf } from "../../src/podcasts/env.js";
import {
  audioNaming,
  buildExtractArgs,
  buildProbeArgs,
  DEMUXER,
  isPlayableCodec,
  parseLocalProbe,
  pinDemuxer,
  sniffInputKind,
} from "../../src/podcasts/extract.js";
import { forwardableRange, guessMime, proxyContentType } from "../../src/podcasts/playback.js";
import { backoffMs, failureStatus, nextPollDelayMs } from "../../src/podcasts/poller.js";
import { UNPLAYED_WINDOW_MS, unplayedWindowStart } from "../../src/podcasts/query.js";
import {
  assertSafeKey,
  buildPreserveKey,
  capBytes,
  decideRetention,
  slug,
  withCollisionSuffix,
  ymd,
} from "../../src/podcasts/retention.js";
import { redactUrlText } from "../../src/podcasts/ssrf.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 9, 12);
const GRACE = 24 * 3_600_000;

const ep = (
  id: string,
  ageDays: number,
  o: { pinned?: boolean; copy?: boolean; exp?: number | null } = {},
) => ({
  id,
  pubDate: NOW - ageDays * DAY,
  pinned: o.pinned ?? false,
  hasCopy: o.copy ?? true,
  retentionExpiredAt: o.exp ?? null,
});

describe("decideRetention", () => {
  const all = { mode: "preserve", kind: "all", value: null } as const;
  const lastN = (n: number) => ({ mode: "preserve", kind: "last_n", value: n }) as const;
  const days = (n: number) => ({ mode: "preserve", kind: "days", value: n }) as const;

  it("all expires nothing", () => {
    const d = decideRetention([ep("a", 400), ep("b", 1)], all, NOW, GRACE);
    expect(d).toEqual({ expire: [], clear: [], purge: [] });
  });

  it("last_n keeps the N newest by pub_date, copy or not, and expires older copies", () => {
    // c (no copy) is among the 2 newest, so only d and e fall out.
    const eps = [ep("a", 1), ep("b", 2, { copy: false }), ep("c", 3), ep("d", 4), ep("e", 5)];
    const d = decideRetention(eps, lastN(2), NOW, GRACE);
    expect(d.expire.sort()).toEqual(["c", "d", "e"]);
    // the ranking counts uncopied episodes: a and b are the 2 newest
    expect(d.expire).not.toContain("a");
    expect(d.purge).toEqual([]);
  });

  it("days expires copies older than N days", () => {
    const d = decideRetention(
      [ep("a", 5), ep("b", 31), ep("c", 90, { copy: false })],
      days(30),
      NOW,
      GRACE,
    );
    expect(d.expire).toEqual(["b"]);
  });

  it("pinned copies are exempt, and an old mark on a pinned copy is cleared", () => {
    const d = decideRetention(
      [ep("a", 90, { pinned: true }), ep("b", 90, { pinned: true, exp: NOW - 5 * DAY })],
      days(30),
      NOW,
      GRACE,
    );
    expect(d.expire).toEqual([]);
    expect(d.clear).toEqual(["b"]);
    expect(d.purge).toEqual([]);
  });

  it("becoming eligible again (policy loosened) clears the mark", () => {
    const eps = [ep("a", 40, { exp: NOW - 2 * DAY })];
    expect(decideRetention(eps, days(30), NOW, GRACE).purge).toEqual(["a"]);
    const loosened = decideRetention(eps, days(60), NOW, GRACE);
    expect(loosened.clear).toEqual(["a"]);
    expect(loosened.purge).toEqual([]);
    expect(decideRetention(eps, all, NOW, GRACE).clear).toEqual(["a"]);
  });

  it("the grace boundary: purge exactly at expired_at + grace, not a millisecond before", () => {
    const at = (exp: number) => decideRetention([ep("a", 40, { exp })], days(30), NOW, GRACE).purge;
    expect(at(NOW - GRACE + 1)).toEqual([]);
    expect(at(NOW - GRACE)).toEqual(["a"]);
    expect(at(NOW - GRACE - 1)).toEqual(["a"]);
  });

  it("a newly eligible copy is only marked now, then purged after the grace (or at once with grace 0)", () => {
    const d = decideRetention([ep("a", 40)], days(30), NOW, GRACE);
    expect(d.expire).toEqual(["a"]);
    expect(d.purge).toEqual([]);
    expect(decideRetention([ep("a", 40)], days(30), NOW, 0).purge).toEqual(["a"]);
  });

  it("a stream feed never expires by policy, but honours an explicit mark (unpin or clear)", () => {
    const stream = { mode: "stream", kind: "days", value: 1 } as const;
    expect(decideRetention([ep("a", 400)], stream, NOW, GRACE)).toEqual({
      expire: [],
      clear: [],
      purge: [],
    });
    const marked = decideRetention(
      [ep("a", 400, { exp: NOW - 2 * DAY }), ep("b", 400, { exp: NOW - 1000 })],
      stream,
      NOW,
      GRACE,
    );
    expect(marked.purge).toEqual(["a"]);
    expect(marked.clear).toEqual([]);
  });

  it("ignores episodes without a copy", () => {
    expect(decideRetention([ep("a", 400, { copy: false })], days(1), NOW, GRACE)).toEqual({
      expire: [],
      clear: [],
      purge: [],
    });
  });
});

describe("preserve keys", () => {
  const parts = {
    prefix: "podcasts/",
    showTitle: "The Show: Part/2",
    podcastId: "ab12cd34-0000-0000-0000-000000000000",
    pubDate: Date.UTC(2026, 10, 2, 23, 59),
    episodeTitle: 'Ep "1" <live>? *now*',
    episodeId: "1f2e3d4c-0000-0000-0000-000000000000",
    ext: "mp3",
  };
  it("builds <prefix><show> [id]/<date> <title> [id].<ext>", () => {
    expect(buildPreserveKey(parts)).toBe(
      "podcasts/The Show Part2 [ab12cd34]/2026-11-02 Ep 1 live now [1f2e3d4c].mp3",
    );
  });
  it("drops forbidden characters, collapses whitespace and trims dots and spaces", () => {
    expect(slug(' a\\b/c:d*e?f"g<h>i|j\u0000k\n l ')).toBe("abcdefghijk l");
    expect(slug("..hidden..")).toBe("hidden");
    expect(slug("a....b")).toBe("a.b");
    expect(slug("   ")).toBe("untitled");
    expect(slug("../..")).toBe("untitled");
  });
  it("caps at 100 bytes without splitting a character", () => {
    const s = slug("é".repeat(200));
    expect(Buffer.byteLength(s)).toBeLessThanOrEqual(100);
    expect(s).toMatch(/^é+$/);
    expect(capBytes("日本語".repeat(50), 100)).toMatch(/^[日本語]+$/);
    expect(Buffer.byteLength(capBytes("日本語".repeat(50), 100))).toBeLessThanOrEqual(100);
  });
  it("hostile titles can never leave the prefix", () => {
    for (const t of ["../../etc/passwd", "..", "/abs/path", "a/../b", "\\..\\x"]) {
      const key = buildPreserveKey({ ...parts, showTitle: t, episodeTitle: t });
      expect(key.startsWith("podcasts/")).toBe(true);
      expect(key).not.toContain("..");
      expect(key.split("/").every((s) => s !== "" && s !== "." && s !== "..")).toBe(true);
      expect(key.split("/")).toHaveLength(3);
    }
  });
  it("assertSafeKey rejects escapes and empty segments", () => {
    assertSafeKey("podcasts/a/b.mp3", "podcasts/");
    for (const bad of [
      "other/a/b.mp3",
      "/podcasts/a/b.mp3",
      "podcasts/../b.mp3",
      "podcasts//b.mp3",
      "podcasts/a/..",
      "podcasts/./b",
    ]) {
      expect(() => assertSafeKey(bad, "podcasts/"), bad).toThrow();
    }
  });
  it("collision suffixes go before the extension", () => {
    expect(withCollisionSuffix("p/s/x [1f2e3d4c].mp3", 2)).toBe("p/s/x [1f2e3d4c]-2.mp3");
    expect(ymd(Date.UTC(2026, 0, 5, 23, 59, 59))).toBe("2026-01-05");
  });
});

describe("poll scheduling arithmetic", () => {
  it("next poll is max(interval, ttl) with ±10% jitter", () => {
    expect(nextPollDelayMs(60, null, 0)).toBe(54 * 60_000);
    expect(nextPollDelayMs(60, null, 0.5)).toBe(60 * 60_000);
    expect(nextPollDelayMs(60, null, 1)).toBe(66 * 60_000);
    expect(nextPollDelayMs(60, 240, 0.5)).toBe(240 * 60_000); // ttl can raise it
    expect(nextPollDelayMs(60, 5, 0.5)).toBe(60 * 60_000); // never below the interval
    for (let i = 0; i <= 20; i++) {
      const d = nextPollDelayMs(100, null, i / 20);
      expect(d).toBeGreaterThanOrEqual(90 * 60_000);
      expect(d).toBeLessThanOrEqual(110 * 60_000);
    }
  });
  it("backoff doubles per failure and caps at 24 h", () => {
    expect(backoffMs(60, 0)).toBe(60 * 60_000);
    expect(backoffMs(60, 1)).toBe(120 * 60_000);
    expect(backoffMs(60, 2)).toBe(240 * 60_000);
    expect(backoffMs(60, 5)).toBe(24 * 3_600_000);
    expect(backoffMs(1440, 0)).toBe(24 * 3_600_000);
    expect(backoffMs(15, 40)).toBe(24 * 3_600_000);
  });
  it("status becomes error from the third failure", () => {
    expect([0, 1, 2, 3, 4].map(failureStatus)).toEqual(["ok", "ok", "ok", "error", "error"]);
  });
  it("the unplayed window is 30 days", () => {
    expect(UNPLAYED_WINDOW_MS).toBe(30 * DAY);
    expect(unplayedWindowStart(NOW)).toBe(NOW - 30 * DAY);
  });
});

describe("feed identity", () => {
  it("normalises case, default ports and fragments but keeps path and query", () => {
    expect(normaliseFeedUrl("HTTPS://Example.COM:443/Feed.xml?Token=AbC#frag")).toBe(
      "https://example.com/Feed.xml?Token=AbC",
    );
    expect(sourceKeyOf("https://example.com/a")).toMatch(/^feed:[0-9a-f]{32}$/);
    expect(sourceKeyOf("https://example.com/a")).toBe(
      `feed:${feedUrlHash("https://example.com/a").slice(0, 32)}`,
    );
    expect(sourceKeyOf("https://example.com/a")).not.toBe(sourceKeyOf("https://example.com/b"));
  });
});

describe("audio extraction commands", () => {
  it("is an args array with -vn -c:a copy and a file-only protocol whitelist", () => {
    const args = buildExtractArgs("/tmp/p/in.mp4", "/tmp/p/out.m4a", "aac", DEMUXER.mp4);
    expect(args).toEqual([
      "-v",
      "error",
      "-nostdin",
      "-y",
      "-protocol_whitelist",
      "file",
      "-f",
      "mov,mp4,m4a,3gp,3g2,mj2",
      "-i",
      "/tmp/p/in.mp4",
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
      "/tmp/p/out.m4a",
    ]);
    expect(buildExtractArgs("/tmp/in", "/tmp/o.mp3", "mp3", DEMUXER.mp3).slice(-3)).toEqual([
      "-f",
      "mp3",
      "/tmp/o.mp3",
    ]);
    for (const a of [args, buildProbeArgs("/tmp/x.mp3", DEMUXER.mp3)]) {
      expect(a).toContain("-protocol_whitelist");
      expect(a.join(" ")).not.toMatch(/https?:\/\//);
    }
  });
  it("probes a local path only", () => {
    const a = buildProbeArgs("/tmp/p/x.mp3", DEMUXER.mp3);
    expect(a.slice(-2)).toEqual(["-i", "/tmp/p/x.mp3"]);
    expect(a.indexOf("-protocol_whitelist")).toBeLessThan(a.indexOf("-i"));
    // The input demuxer is always pinned, and before the input.
    expect(a.slice(a.indexOf("-f"), a.indexOf("-f") + 2)).toEqual(["-f", "mp3"]);
    expect(a.indexOf("-f")).toBeLessThan(a.indexOf("-i"));
  });
  it("pins the demuxer from magic bytes and the enclosure class (finding 4)", async () => {
    const mp4 = Buffer.concat([
      Buffer.from([0, 0, 0, 0x20]),
      Buffer.from("ftypM4A "),
      Buffer.alloc(8),
    ]);
    const id3 = Buffer.from("ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0000");
    const adts = Buffer.from([0xff, 0xf1, 0x50, 0x80, 0, 0, 0, 0, 0, 0, 0, 0]);
    const mpeg = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(sniffInputKind(mp4)).toBe("mp4");
    expect(sniffInputKind(id3)).toBe("mp3");
    expect(sniffInputKind(adts)).toBe("aac");
    expect(sniffInputKind(mpeg)).toBe("mp3");
    expect(sniffInputKind(Buffer.from("OggS\u0000\u0002..........."))).toBe("ogg");
    expect(sniffInputKind(Buffer.from("fLaC\u0000\u0000\u0000\u0010........"))).toBe("flac");
    expect(sniffInputKind(Buffer.from("RIFF\u0001\u0002\u0003\u0004WAVEfmt "))).toBe("wav");
    // Playlists and script-like containers are not accepted.
    expect(sniffInputKind(Buffer.from("#EXTM3U\n#EXT-X-VERSION:3\n"))).toBeNull();
    expect(sniffInputKind(Buffer.from("ffconcat version 1.0\nfile '/etc/passwd'\n"))).toBeNull();
    expect(sniffInputKind(Buffer.from("<html><body>404</body></html>"))).toBeNull();

    const dir = await mkdtemp(join(tmpdir(), "sniff-"));
    try {
      const write = async (name: string, b: Buffer) => {
        const p = join(dir, name);
        await writeFile(p, b);
        return p;
      };
      expect(await pinDemuxer(await write("a.mp4", mp4), "video")).toBe(DEMUXER.mp4);
      expect(await pinDemuxer(await write("a2.mp4", mp4), "audio")).toBe(DEMUXER.mp4);
      // A video enclosure that is not an MP4 container is refused (class mismatch).
      expect(await pinDemuxer(await write("a.mp3", id3), "video")).toBeNull();
      expect(await pinDemuxer(await write("a.mp3b", id3), "audio")).toBe("mp3");
      expect(await pinDemuxer(await write("p.m3u8", Buffer.from("#EXTM3U\n")), "audio")).toBeNull();
      expect(await pinDemuxer(join(dir, "missing"), "audio")).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("reads streams: audio, real video vs cover art, codec and naming", () => {
    const j = (streams: unknown[], fmt = "mov,mp4,m4a,3gp,3g2,mj2") =>
      JSON.stringify({
        format: { duration: "12.5", format_name: fmt, bit_rate: "64000" },
        streams,
      });
    const mp3 = parseLocalProbe(
      j(
        [
          { codec_type: "audio", codec_name: "mp3", sample_rate: "44100", channels: 2 },
          { codec_type: "video", codec_name: "mjpeg", disposition: { attached_pic: 1 } },
        ],
        "mp3",
      ),
    );
    expect(mp3).toMatchObject({
      hasAudio: true,
      hasVideo: false,
      audioCodec: "mp3",
      durationMs: 12_500,
    });
    expect(audioNaming(mp3 as never)).toEqual({ ext: "mp3", mime: "audio/mpeg" });
    const mp4 = parseLocalProbe(
      j([
        { codec_type: "audio", codec_name: "aac" },
        { codec_type: "video", codec_name: "h264" },
      ]),
    );
    expect(mp4).toMatchObject({ hasAudio: true, hasVideo: true, audioCodec: "aac" });
    expect(audioNaming({ ...(mp4 as object), hasVideo: false } as never)).toEqual({
      ext: "m4a",
      mime: "audio/mp4",
    });
    expect(parseLocalProbe("<html>")).toBeNull();
    expect(isPlayableCodec("mp3")).toBe(true);
    expect(isPlayableCodec("ac3")).toBe(false);
    expect(isPlayableCodec(null)).toBe(false);
  });
});

describe("playback helpers", () => {
  it("guesses a mime from the feed type or the extension", () => {
    expect(guessMime("audio/mpeg", "https://x.test/a")).toBe("audio/mpeg");
    expect(guessMime("application/octet-stream", "https://x.test/a.m4a?x=1")).toBe("audio/mp4");
    expect(guessMime(null, "https://x.test/v.mp4")).toBe("video/mp4");
    expect(guessMime("text/html", "https://x.test/a")).toBe("application/octet-stream");
  });
  it("never returns a type that cannot be a header value (finding 11)", () => {
    expect(guessMime("audio/mpeg\r\nX-Evil: 1", "https://x.test/a.mp3")).toBe("audio/mpeg");
    expect(guessMime("audio/mp\nx", "https://x.test/a")).toBe("application/octet-stream");
    expect(proxyContentType("audio/mpeg\r\nX: y", "audio/mp4")).toBe("audio/mp4");
    for (const t of [null, "audio/mpeg\r\nX-Evil: 1", "audio/\u0000x", "video mp4"]) {
      const out = guessMime(t, "https://x.test/a");
      expect(out === "application/octet-stream" || /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(out)).toBe(
        true,
      );
    }
  });
  it("proxies the upstream type only when it is audio or MP4 video", () => {
    expect(proxyContentType("audio/ogg; codecs=opus", "audio/mpeg")).toBe("audio/ogg");
    expect(proxyContentType("text/html", "audio/mpeg")).toBe("audio/mpeg");
    expect(proxyContentType("application/x-shockwave-flash", "application/octet-stream")).toBe(
      "application/octet-stream",
    );
    expect(proxyContentType("video/mp4", "audio/mpeg")).toBe("video/mp4");
  });
  it("forwards a single simple range only", () => {
    expect(forwardableRange("bytes=0-99")).toBe("bytes=0-99");
    expect(forwardableRange("bytes=100-")).toBe("bytes=100-");
    expect(forwardableRange("bytes=-500")).toBe("bytes=-500");
    expect(forwardableRange("bytes=0-1,5-9")).toBeUndefined();
    expect(forwardableRange("items=0-1")).toBeUndefined();
    expect(forwardableRange(undefined)).toBeUndefined();
  });
});

describe("discovery mapping", () => {
  it("keeps five fields, drops artwork and invalid feed URLs, and dedupes", () => {
    const out = mapResults(
      {
        results: [
          {
            collectionName: "Show &amp; Tell",
            artistName: "Ann",
            feedUrl: "https://f.example.com/a.xml?k=1",
            collectionId: 42,
            trackCount: 10,
            artworkUrl600: "https://img.example.com/x.jpg",
          },
          { collectionName: "No feed", artistName: "B" },
          { collectionName: "Bad feed", feedUrl: "ftp://x/y" },
          { collectionName: "Userinfo", feedUrl: "https://u:p@x.example.com/y" },
          { collectionName: "Dup", feedUrl: "https://f.example.com/a.xml?k=1" },
          {
            collectionName: "Second",
            feedUrl: "http://g.example.com/b",
            collectionId: "77",
            trackCount: -3,
          },
        ],
      },
      10,
    );
    expect(out).toEqual([
      {
        title: "Show & Tell",
        author: "Ann",
        feedUrl: "https://f.example.com/a.xml?k=1",
        itunesId: "42",
        episodeCount: 10,
      },
      {
        title: "Second",
        author: null,
        feedUrl: "http://g.example.com/b",
        itunesId: "77",
        episodeCount: null,
      },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/artwork|img\.example/);
    expect(mapResults({ results: "nope" }, 5)).toEqual([]);
    expect(mapResults(null, 5)).toEqual([]);
    const two = [
      { collectionName: "A", feedUrl: "https://f.example.com/1" },
      { collectionName: "B", feedUrl: "https://f.example.com/2" },
    ];
    expect(mapResults({ results: two }, 1)).toHaveLength(1);
    expect(normaliseTerm("  Hello   WORLD ")).toBe("hello world");
  });
});

describe("podcast config", () => {
  const base = {
    SB_PUBLIC_URL: "https://sb.example.test",
    SB_SECRET_KEY: "x".repeat(40),
    SB_S3_ENDPOINT: "http://127.0.0.1:9000",
    SB_S3_BUCKET: "b",
    SB_S3_ACCESS_KEY_ID: "k",
    SB_S3_SECRET_ACCESS_KEY: "s",
  };
  it("has the documented defaults", () => {
    const c = loadConfig(base).podcasts;
    expect(c).toMatchObject({
      enabled: true,
      pollCron: "*/10 * * * *",
      pollMinutes: 60,
      pollBatch: 20,
      pollConcurrency: 2,
      maxFeedMb: 5,
      maxEpisodesPerFeed: 5000,
      maxEpisodeMb: 1024,
      preserveConcurrency: 1,
      retentionGraceHours: 24,
      backfillMax: 200,
      proxyAll: false,
      proxyMaxPerUser: 2,
      searchEnabled: true,
      searchUrl: "https://itunes.apple.com/search",
      searchCountry: "US",
      cacheMb: 2048,
      extractTimeoutSeconds: 600,
    });
    expect(c.allowHosts.empty).toBe(true);
  });
  it("rejects out-of-range values and an unparsable allow-list entry", () => {
    expect(() => loadConfig({ ...base, SB_PODCAST_POLL_MINUTES: "5" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, SB_PODCAST_POLL_CONCURRENCY: "9" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, SB_PODCAST_SEARCH_COUNTRY: "USA" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, SB_PODCAST_ALLOW_HOSTS: "10.0.0.0/99" })).toThrow(
      /ALLOW_HOSTS/,
    );
    expect(() => loadConfig({ ...base, SB_PODCAST_ALLOW_HOSTS: "ok.lan, bad host!" })).toThrow(
      ConfigError,
    );
  });
  it("warns about a non-empty allow-list", () => {
    const c = loadConfig({ ...base, SB_PODCAST_ALLOW_HOSTS: "feeds.lan,10.0.0.0/8" });
    expect(
      c.warnings.some((w) => w.includes("SB_PODCAST_ALLOW_HOSTS") && w.includes("feeds.lan")),
    ).toBe(true);
    expect(c.podcasts.allowHosts.entries).toEqual(["feeds.lan", "10.0.0.0/8"]);
    expect(loadConfig(base).warnings.some((w) => w.includes("ALLOW_HOSTS"))).toBe(false);
  });
});

describe("redaction helper", () => {
  it("replaces URLs by scheme://host", () => {
    expect(redactUrlText("GET https://a.example.com/x/y?token=Z failed")).toBe(
      "GET https://a.example.com failed",
    );
  });
});

describe("no outbound HTTP outside safeFetch", () => {
  const dir = join(import.meta.dirname, "../../src/podcasts");
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && f !== "safe-fetch.ts");
  it("scans every podcast module", () => expect(files.length).toBeGreaterThan(8));
  for (const f of files) {
    it(`${f} makes no outbound request by itself`, () => {
      const src = readFileSync(join(dir, f), "utf8")
        // comments may talk about these APIs
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      for (const forbidden of [
        /\bfetch\(/,
        /http\.request/,
        /https\.request/,
        /net\.connect/,
        /undici/,
        /from "node:(https?|net|tls|dgram)"/,
        /\.createConnection\(/,
      ]) {
        // `deps.fetch(` / `env.fetch(` / `ctx.fetch(` are the injected safeFetch
        const hits = src
          .split("\n")
          .filter((l) => forbidden.test(l) && !/(env|deps|ctx|p|this)\.fetch\(/.test(l));
        expect(hits, `${f}: ${forbidden}`).toEqual([]);
      }
    });
  }
  it("spawns ffmpeg and ffprobe only with args arrays", () => {
    const src = readFileSync(join(dir, "extract.ts"), "utf8");
    expect(src).not.toMatch(/\bexec\(|execSync|shell:\s*true/);
    expect(src).toContain("runProcess");
  });
});
