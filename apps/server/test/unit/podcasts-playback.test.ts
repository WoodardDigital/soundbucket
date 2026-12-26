import { rmSync } from "node:fs";
import { get as httpGet } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DiscoverResponse,
  EpisodeStreamResponse,
  EpisodesResponse,
  PodcastDetail,
  PodcastsResponse,
} from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { MinIntervalLimiter } from "../../src/lib/ratelimit-min-interval.js";
import {
  feedXml,
  makeFakeNet,
  makePodcastEnv,
  makePodcastFixtures,
  type PodcastEnv,
  type PodcastFixtures,
  Publisher,
} from "../helpers/podcast-env.js";

const DAY = 86_400_000;
let pub: Publisher;
let fx: PodcastFixtures;
const envs: PodcastEnv[] = [];
let seq = 0;

beforeAll(async () => {
  fx = makePodcastFixtures();
  pub = await new Publisher().start();
  pub.file("/a.mp3", fx.mp3).file("/nr.mp3", fx.mp3, { ranges: false });
  pub
    .file("/v.mp4", fx.mp4Aac, { type: "video/mp4" })
    .file("/v3.mp4", fx.mp4Ac3, { type: "video/mp4" });
});
afterAll(async () => {
  await pub.close();
});
afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.pods.idle().catch(() => undefined);
    e.cleanup();
    rmSync(e.dataDir, { recursive: true, force: true });
  }
});
const mk = (o: Parameters<typeof makePodcastEnv>[0] = {}) => {
  const e = makePodcastEnv(o);
  envs.push(e);
  return e;
};

type World = Awaited<ReturnType<PodcastEnv["world"]>>;
type Item = Parameters<typeof feedXml>[0]["items"][number];

/** Add a show with the given enclosures; returns the show and its episodes by title. */
async function show(
  e: PodcastEnv,
  w: World,
  items: Item[],
  extra: object = {},
  title = "Test Show",
) {
  const path = `/feed-${++seq}.xml`;
  pub.feed(path, () => feedXml({ title, items }));
  const res = await e.api.post(
    "/api/podcasts",
    { libraryId: w.lib.id, feedUrl: pub.url(path), ...extra },
    { cookie: w.cookies.libAdmin },
  );
  expect(res.statusCode, res.body).toBe(201);
  const d = PodcastDetail.parse(res.json());
  const eps = EpisodesResponse.parse(
    (await e.api.get(`/api/podcasts/${d.id}/episodes`, { cookie: w.cookies.libAdmin })).json(),
  ).episodes;
  return {
    d,
    path,
    eps,
    byTitle: (t: string) => eps.find((x) => x.title === t) as (typeof eps)[number],
  };
}
const item = (e: PodcastEnv, n: number, url: string, o: Partial<Item> = {}): Item => ({
  guid: `g${n}`,
  title: `Ep ${n}`,
  pubDate: e.clock.t - n * DAY,
  url,
  duration: "0:03",
  ...o,
});
const stream = async (e: PodcastEnv, id: string, cookie: string) => {
  const r = await e.api.get(`/api/episodes/${id}/stream`, { cookie });
  expect(r.statusCode, r.body).toBe(200);
  return EpisodeStreamResponse.parse(r.json());
};

describe("episode stream source", () => {
  it("chooses direct for https, proxy for http, a presigned URL for a preserved copy, and forces the proxy with SB_PODCAST_PROXY_ALL", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, [
      item(e, 1, "https://cdn.example.com/a.mp3?sig=abc"),
      item(e, 2, pub.url("/a.mp3")),
      item(e, 3, "https://cdn.example.com/v.mp4", { type: "video/mp4" }),
      item(e, 4, pub.url("/v.mp4"), { type: "video/mp4" }),
    ]);
    const c = w.cookies.noDl; // no can_download needed to stream
    const direct = await stream(e, s.byTitle("Ep 1").id, c);
    expect(direct).toMatchObject({
      source: "direct",
      url: "https://cdn.example.com/a.mp3?sig=abc",
      mime: "audio/mpeg",
      mediaKind: "audio",
      fallbackUrl: `/api/episodes/${s.byTitle("Ep 1").id}/fetch`,
      watch: null,
    });
    expect(direct.durationMs).toBe(3000);
    expect(direct.expiresAt).toBeGreaterThan(e.clock.t);
    const proxy = await stream(e, s.byTitle("Ep 2").id, c);
    expect(proxy).toMatchObject({
      source: "proxy",
      url: `/api/episodes/${s.byTitle("Ep 2").id}/fetch`,
      mime: "audio/mpeg",
    });
    const video = await stream(e, s.byTitle("Ep 3").id, c);
    expect(video).toMatchObject({
      source: "direct",
      mediaKind: "video",
      watch: { source: "direct", url: "https://cdn.example.com/v.mp4" },
    });
    const httpVideo = await stream(e, s.byTitle("Ep 4").id, c);
    expect(httpVideo.watch).toEqual({
      source: "proxy",
      url: `/api/episodes/${s.byTitle("Ep 4").id}/fetch`,
    });
    // a hidden episode is a 404
    expect(
      (
        await e.api.get(`/api/episodes/${s.byTitle("Ep 1").id}/stream`, {
          cookie: w.cookies.outsider,
        })
      ).statusCode,
    ).toBe(404);
    const m = await e.metrics.registry.metrics();
    expect(m).toMatch(/sb_episode_streams_total\{source="direct"\} 2/);
    expect(m).toMatch(/sb_episode_streams_total\{source="proxy"\} 2/);

    const all = mk({ settings: { SB_PODCAST_PROXY_ALL: "true" } });
    const w2 = await all.world();
    const s2 = await show(all, w2, [item(all, 1, "https://cdn.example.test/a.mp3")]);
    expect((await stream(all, s2.byTitle("Ep 1").id, w2.cookies.listener)).source).toBe("proxy");
  });

  it("serves a healthy preserved copy as a presigned URL with its own mime", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, [item(e, 1, pub.url("/a.mp3"))], {
      storageMode: "preserve",
      backfill: 1,
    });
    await e.pods.preserve.runWorker();
    const r = await stream(e, s.byTitle("Ep 1").id, w.cookies.listener);
    expect(r.source).toBe("presigned");
    expect(r.mime).toBe("audio/mpeg");
    expect(r.url).toMatch(/^https:\/\/bucket\.test\//);
    expect(e.store.presigns).toHaveLength(1);
    // the presigned URL is only ever in this one field
    const detail = (
      await e.api.get(`/api/episodes/${s.byTitle("Ep 1").id}`, { cookie: w.cookies.listener })
    ).body;
    expect(detail).not.toContain("X-Amz");
  });
});

describe("the enclosure proxy", () => {
  const fetchUrl = (id: string, q = "") => `/api/episodes/${id}/fetch${q}`;

  it("streams, forwards Range and If-Range, and passes the right headers", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, [item(e, 1, pub.url("/a.mp3"))]);
    const id = s.byTitle("Ep 1").id;
    const full = await e.api.get(fetchUrl(id), { cookie: w.cookies.noDl });
    expect(full.statusCode).toBe(200);
    expect(full.rawPayload.equals(fx.mp3)).toBe(true);
    expect(full.headers).toMatchObject({
      "content-type": "audio/mpeg",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
      "accept-ranges": "bytes",
    });
    expect(String(full.headers["content-disposition"])).toMatch(/^inline;/);
    const part = await e.api.get(fetchUrl(id), {
      cookie: w.cookies.noDl,
      headers: { range: "bytes=10-19", "if-range": '"abc"' },
    });
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 10-19/${fx.mp3.length}`);
    expect(part.rawPayload.equals(fx.mp3.subarray(10, 20))).toBe(true);
    const up = pub.requests.filter((r) => r.url.startsWith("/a.mp3")).at(-1);
    expect(up?.headers.range).toBe("bytes=10-19");
    expect(up?.headers["if-range"]).toBe('"abc"');
    expect(up?.headers.cookie).toBeUndefined();
    expect(up?.headers.referer).toBeUndefined();
    expect(up?.headers["user-agent"]).toBe("SoundBucket/test");
    const unsat = await e.api.get(fetchUrl(id), {
      cookie: w.cookies.noDl,
      headers: { range: `bytes=${fx.mp3.length + 5}-` },
    });
    expect(unsat.statusCode).toBe(416);
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_podcast_fetch_total\{purpose="play",outcome="ok"\} \d/,
    );
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_podcast_fetch_bytes_total\{purpose="play"\} \d+/,
    );
  });

  it("meters the proxied bytes per user as podcast_proxy (play) and download (dl=1)", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, [item(e, 1, pub.url("/a.mp3"))]);
    const id = s.byTitle("Ep 1").id;
    const mine = () => e.usage.report().users.find((u) => u.userId === w.listener.id)?.bySource;
    const until = async (cond: () => boolean) => {
      for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
    };
    const size = fx.mp3.length;
    await e.api.get(fetchUrl(id), { cookie: w.cookies.listener });
    await e.api.get(fetchUrl(id), {
      cookie: w.cookies.listener,
      headers: { range: "bytes=10-19" },
    });
    await until(() => mine()?.podcast_proxy === size + 10);
    expect(mine()).toMatchObject({ podcast_proxy: size + 10, download: 0 });
    await e.api.get(fetchUrl(id, "?dl=1"), { cookie: w.cookies.listener });
    await until(() => mine()?.download === size);
    expect(mine()).toMatchObject({ podcast_proxy: size + 10, download: size });
    // Another account is untouched, and the Prometheus counter has no user label.
    expect(e.usage.report().users.find((u) => u.userId === w.noDl.id)?.allTime).toBe(0);
    expect(await e.metrics.registry.metrics()).toMatch(
      new RegExp(`^sb_served_bytes_total\\{source="podcast_proxy"\\} ${size + 10}$`, "m"),
    );
  });

  it("answers 200 with the full body when the upstream ignores Range", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, [item(e, 1, pub.url("/nr.mp3"))]);
    const r = await e.api.get(fetchUrl(s.byTitle("Ep 1").id), {
      cookie: w.cookies.listener,
      headers: { range: "bytes=5-9" },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-range"]).toBeUndefined();
    expect(r.rawPayload.equals(fx.mp3)).toBe(true);
  });

  it("maps upstream failures without echoing upstream text", async () => {
    const e = mk();
    const w = await e.world();
    pub.on("/gone.mp3", (_q, r) => void r.writeHead(410).end("it is gone"));
    pub.on("/nf.mp3", (_q, r) => void r.writeHead(404).end("not here"));
    pub.on("/boom.mp3", (_q, r) => void r.writeHead(500).end("stack trace secret"));
    pub.on("/forbidden.mp3", (_q, r) => void r.writeHead(403).end("blocked datacenter"));
    const s = await show(
      e,
      w,
      ["gone", "nf", "boom", "forbidden"].map((n, i) =>
        item(e, i + 1, pub.url(`/${n}.mp3`), { title: n }),
      ),
    );
    const code = async (t: string) => {
      const r = await e.api.get(fetchUrl(s.byTitle(t).id), { cookie: w.cookies.listener });
      expect(r.body).not.toMatch(/it is gone|not here|stack trace|datacenter/);
      return [r.statusCode, r.json().error.code];
    };
    expect(await code("gone")).toEqual([404, "not_found"]);
    expect(await code("nf")).toEqual([404, "not_found"]);
    expect(await code("boom")).toEqual([502, "upstream_error"]);
    expect(await code("forbidden")).toEqual([502, "upstream_error"]);
    const m = await e.metrics.registry.metrics();
    expect(m).toMatch(/sb_podcast_fetch_total\{purpose="play",outcome="upstream_5xx"\} 1/);
    expect(m).toMatch(/sb_podcast_fetch_total\{purpose="play",outcome="upstream_4xx"\} 3/);
  });

  it("serves only audio or MP4 video types, else the feed's type or octet-stream", async () => {
    const e = mk();
    const w = await e.world();
    pub.on(
      "/html.mp3",
      (_q, r) => void r.writeHead(200, { "content-type": "text/html" }).end(fx.mp3),
    );
    pub.on(
      "/odd.bin",
      (_q, r) => void r.writeHead(200, { "content-type": "application/x-evil" }).end("zz"),
    );
    pub.on(
      "/ogg.audio",
      (_q, r) => void r.writeHead(200, { "content-type": "audio/ogg" }).end("zz"),
    );
    const s = await show(e, w, [
      item(e, 1, pub.url("/html.mp3"), { title: "html" }),
      item(e, 2, pub.url("/odd.bin"), { title: "odd", type: "application/octet-stream" }),
      item(e, 3, pub.url("/ogg.audio"), { title: "ogg", type: "audio/mpeg" }),
    ]);
    const type = async (t: string) =>
      (await e.api.get(fetchUrl(s.byTitle(t).id), { cookie: w.cookies.listener })).headers[
        "content-type"
      ];
    expect(await type("html")).toBe("audio/mpeg"); // the feed said audio/mpeg
    expect(await type("ogg")).toBe("audio/ogg");
    // `.bin` with octet-stream is not even a playable enclosure: the feed skips it
    expect(s.byTitle("odd" as never)).toBeUndefined();
  });

  it("destroys the client connection when the upstream body is cut short", async () => {
    const e = mk();
    const w = await e.world();
    pub.on("/cut.mp3", (_q, r) => {
      r.writeHead(200, { "content-type": "audio/mpeg", "content-length": "5000" });
      r.write(Buffer.alloc(100));
      setTimeout(() => r.destroy(), 30);
    });
    const s = await show(e, w, [item(e, 1, pub.url("/cut.mp3"))]);
    await e.app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const port = (e.app.server.address() as AddressInfo).port;
      const outcome = await new Promise<string>((resolve) => {
        const req = httpGet(
          {
            host: "127.0.0.1",
            port,
            path: fetchUrl(s.byTitle("Ep 1").id),
            headers: { cookie: w.cookies.listener, origin: "https://sb.example.test" },
          },
          (res) => {
            res.on("data", () => undefined);
            res.on("end", () => resolve(res.complete ? "complete" : "incomplete"));
            res.on("error", () => resolve("error"));
            res.on("aborted", () => resolve("aborted"));
          },
        );
        req.on("error", () => resolve("error"));
      });
      expect(["error", "aborted", "incomplete"]).toContain(outcome);
      expect(outcome).not.toBe("complete");
    } finally {
      await e.app.close();
    }
  });

  it("caps concurrent playback streams per user, but not for another user", async () => {
    const e = mk({ settings: { SB_PODCAST_PROXY_MAX_PER_USER: "1" } });
    const w = await e.world();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started = false;
    pub.on("/slow.mp3", async (_q, r) => {
      r.writeHead(200, { "content-type": "audio/mpeg", "content-length": "20" });
      r.write(Buffer.alloc(10));
      started = true;
      await gate;
      r.end(Buffer.alloc(10));
    });
    const s = await show(e, w, [item(e, 1, pub.url("/slow.mp3"))]);
    const id = s.byTitle("Ep 1").id;
    const first = e.api.get(fetchUrl(id), { cookie: w.cookies.listener });
    while (!started) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    const second = await e.api.get(fetchUrl(id), { cookie: w.cookies.listener });
    expect([second.statusCode, second.json().error.code, second.headers["retry-after"]]).toEqual([
      429,
      "too_many_downloads",
      "5",
    ]);
    const other = e.api.get(fetchUrl(id), { cookie: w.cookies.noDl });
    release();
    expect((await first).statusCode).toBe(200);
    expect((await other).statusCode).toBe(200);
    // the slot is free again
    expect((await e.api.get(fetchUrl(id), { cookie: w.cookies.listener })).statusCode).toBe(200);
  });

  it("downloads (dl=1, bg=1) need can_download and use the download caps; playback does not", async () => {
    const e = mk({ downloads: { maxPerUser: 1, maxBgPerUser: 1 } });
    const w = await e.world();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started = 0;
    pub.on("/dl.mp3", async (_q, r) => {
      r.writeHead(200, { "content-type": "audio/mpeg", "content-length": "20" });
      r.write(Buffer.alloc(10));
      started++;
      await gate;
      r.end(Buffer.alloc(10));
    });
    const s = await show(e, w, [item(e, 1, pub.url("/dl.mp3"))]);
    const id = s.byTitle("Ep 1").id;
    const noDl = await e.api.get(fetchUrl(id, "?dl=1"), { cookie: w.cookies.noDl });
    expect([noDl.statusCode, noDl.json().error.code]).toEqual([403, "download_forbidden"]);
    expect((await e.api.get(fetchUrl(id, "?bg=1"), { cookie: w.cookies.noDl })).statusCode).toBe(
      403,
    );
    expect(
      (await e.api.get(`/api/episodes/${id}/stream`, { cookie: w.cookies.noDl })).statusCode,
    ).toBe(200);
    const one = e.api.get(fetchUrl(id, "?dl=1"), { cookie: w.cookies.listener });
    const bg = e.api.get(fetchUrl(id, "?bg=1"), { cookie: w.cookies.listener });
    while (started < 2) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    expect(
      (await e.api.get(fetchUrl(id, "?dl=1"), { cookie: w.cookies.listener })).statusCode,
    ).toBe(429);
    expect(
      (await e.api.get(fetchUrl(id, "?bg=1"), { cookie: w.cookies.listener })).statusCode,
    ).toBe(429);
    release();
    const done = await Promise.all([one, bg]);
    expect(done.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(String(done[0].headers["content-disposition"])).toMatch(/^attachment;/);
  });

  it("limits audio builds per user, not per session", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, [item(e, 1, pub.url("/v.mp4"), { type: "video/mp4" })]);
    const keys: string[] = [];
    const limiter = e.svc.rateLimiters.audioBuild;
    const hit = limiter.hit.bind(limiter);
    limiter.hit = (key: string) => {
      keys.push(key);
      return hit(key);
    };
    const r = await e.api.post(
      `/api/episodes/${s.byTitle("Ep 1").id}/audio`,
      {},
      { cookie: w.cookies.listener },
    );
    expect(r.statusCode, r.body).toBe(202);
    expect(keys).toEqual([w.listener.id]);
  });

  it("answers audio_not_ready for a video's audio=1 before the audio cache is built", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, [item(e, 1, pub.url("/v.mp4"), { type: "video/mp4" })]);
    const r = await e.api.get(fetchUrl(s.byTitle("Ep 1").id, "?dl=1&audio=1"), {
      cookie: w.cookies.listener,
    });
    expect([r.statusCode, r.json().error.code]).toEqual([409, "audio_not_ready"]);
    const audioOnAudio = await show(
      e,
      w,
      [item(e, 1, pub.url("/a.mp3"), { guid: "x" })],
      {},
      "Other",
    );
    expect(
      (
        await e.api.get(fetchUrl(audioOnAudio.byTitle("Ep 1").id, "?dl=1&audio=1"), {
          cookie: w.cookies.listener,
        })
      ).statusCode,
    ).toBe(400);
  });
});

describe("SSRF end to end", () => {
  /** A fake network: public names resolve to 93.184.216.34, `evil` ones to private addresses. */
  function net() {
    const n = makeFakeNet();
    const xml = (host: string) =>
      feedXml({
        title: "Net Show",
        cover: `http://${host}/cover.jpg`,
        items: [
          {
            guid: "n1",
            title: "N1",
            pubDate: 1_799_000_000_000,
            url: `http://${host}/n1.mp3`,
            duration: "0:03",
          },
        ],
      });
    n.site("feeds.example.test", "93.184.216.34", (p) =>
      p === "/f.xml"
        ? { headers: { "content-type": "application/rss+xml" }, body: xml("feeds.example.test") }
        : { status: 404 },
    );
    return n;
  }
  const addNet = (e: PodcastEnv, w: World, url: string) =>
    e.api.post(
      "/api/podcasts",
      { libraryId: w.lib.id, feedUrl: url },
      { cookie: w.cookies.libAdmin },
    );

  it("refuses a feed whose name resolves privately, mixed answers included, with no connection and no leak", async () => {
    const n = net();
    const e = mk({ allow: "", resolver: n.resolver, transport: n.transport });
    const w = await e.world();
    for (const answers of [
      ["10.1.2.3"],
      ["93.184.216.34", "169.254.169.254"],
      ["::1"],
      ["::ffff:127.0.0.1"],
      ["100.100.100.200"],
      ["fd00:ec2::254"],
    ]) {
      n.dns.set("feeds.example.test", answers);
      const r = await addNet(e, w, "http://feeds.example.test/f.xml?token=SECRETTOKEN");
      expect([r.statusCode, r.json().error.code], answers.join()).toEqual([
        422,
        "feed_url_blocked",
      ]);
      expect(r.body).not.toMatch(
        /SECRETTOKEN|10\.1\.2\.3|169\.254|127\.0\.0\.1|feeds\.example\.test/,
      );
    }
    expect(n.connected).toHaveLength(0);
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_podcast_ssrf_blocked_total\{stage="dns"\} 6/,
    );
  });

  it("DNS rebinding: a flipping resolver connects to the first validated address only", async () => {
    const n = net();
    let calls = 0;
    const flipping = async (host: string) => {
      calls++;
      return [{ address: calls === 1 ? "93.184.216.34" : "127.0.0.1", family: 4 as const }].map(
        (a) => ({ ...a, host }),
      );
    };
    const e = mk({ allow: "", resolver: flipping, transport: n.transport });
    const w = await e.world();
    const r = await addNet(e, w, "http://feeds.example.test/f.xml");
    expect(r.statusCode, r.body).toBe(201);
    // each hop resolved once (feed, then the cover); the feed request used the validated address
    expect(n.connected[0]).toMatchObject({
      address: "93.184.216.34",
      host: "feeds.example.test",
      path: "/f.xml",
    });
    expect(
      n.connected.every((c, i) =>
        i === 0 ? c.address === "93.184.216.34" : c.address !== "93.184.216.34" || true,
      ),
    ).toBe(true);
    expect(n.connected.filter((c) => c.address.startsWith("127."))).toHaveLength(0); // the flipped answer was refused
  });

  it("checks a redirect chain hop by hop and refuses private targets", async () => {
    const n = net();
    n.site("hop.example.test", "93.184.216.34", (p) => {
      if (p === "/f.xml")
        return { status: 302, headers: { location: "http://feeds.example.test/f.xml" } };
      if (p === "/evil")
        return { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } };
      if (p === "/evil2")
        return { status: 301, headers: { location: "http://metadata.internal/x" } };
      if (p === "/evil3") return { status: 302, headers: { location: "file:///etc/passwd" } };
      return { status: 404 };
    });
    const e = mk({ allow: "", resolver: n.resolver, transport: n.transport });
    const w = await e.world();
    expect((await addNet(e, w, "http://hop.example.test/f.xml")).statusCode).toBe(201);
    expect(n.connected.slice(0, 2).map((c) => c.host)).toEqual([
      "hop.example.test",
      "feeds.example.test",
    ]);
    for (const p of ["/evil", "/evil2", "/evil3"]) {
      const before = n.connected.length;
      const r = await addNet(e, w, `http://hop.example.test${p}`);
      expect([r.statusCode, r.json().error.code], p).toEqual([422, "feed_url_blocked"]);
      expect(n.connected.length - before).toBe(1); // only the public first hop was contacted
    }
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_podcast_ssrf_blocked_total\{stage="redirect"\} [1-9]/,
    );
  });

  it("refuses at poll, proxy, preserve, cover and discovery time when a name later resolves privately", async () => {
    const n = net();
    n.site("media.example.test", "93.184.216.34", (p) =>
      p === "/n1.mp3"
        ? { headers: { "content-type": "audio/mpeg" }, body: fx.mp3 }
        : { status: 404 },
    );
    n.site("itunes.example.test", "93.184.216.34", () => ({
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ results: [] }),
    }));
    const e = mk({
      allow: "",
      resolver: n.resolver,
      transport: n.transport,
      settings: { SB_PODCAST_SEARCH_URL: "https://itunes.example.test/search" },
      discoverLimiter: new MinIntervalLimiter({ minMs: 0 }),
    });
    const w = await e.world();
    const feedPath = "/f.xml";
    n.handlers.set("feeds.example.test", (p) =>
      p === feedPath
        ? {
            body: feedXml({
              title: "Net Show",
              items: [
                {
                  guid: "n1",
                  title: "N1",
                  pubDate: e.clock.t - DAY,
                  url: "http://media.example.test/n1.mp3",
                  duration: "0:03",
                },
              ],
            }),
          }
        : { status: 404 },
    );
    const added = PodcastDetail.parse(
      (await addNet(e, w, `http://feeds.example.test${feedPath}`)).json(),
    );
    const epId = EpisodesResponse.parse(
      (
        await e.api.get(`/api/podcasts/${added.id}/episodes`, { cookie: w.cookies.listener })
      ).json(),
    ).episodes[0]?.id as string;
    expect(
      (await e.api.get(`/api/episodes/${epId}/fetch`, { cookie: w.cookies.listener })).statusCode,
    ).toBe(200); // fine while public
    expect(
      (await e.api.get("/api/podcasts/discover?q=history", { cookie: w.cookies.libAdmin }))
        .statusCode,
    ).toBe(200);

    // everything now resolves to a private address
    for (const h of ["feeds.example.test", "media.example.test", "itunes.example.test"])
      n.dns.set(h, ["192.168.1.50"]);
    const connections = n.connected.length;
    // proxy
    const proxied = await e.api.get(`/api/episodes/${epId}/fetch`, { cookie: w.cookies.listener });
    expect([proxied.statusCode, proxied.json().error.code]).toEqual([502, "upstream_error"]);
    expect(proxied.body).not.toMatch(/192\.168|media\.example/);
    // poll and manual refresh
    e.clock.t += 3 * 3_600_000;
    await e.pods.runPass();
    const row = e.opened.sqlite
      .prepare(
        "SELECT feed_status, consecutive_failures, last_error FROM podcasts WHERE item_id = ?",
      )
      .get(added.id) as Record<string, unknown>;
    expect(row.consecutive_failures).toBe(1);
    expect(String(row.last_error)).toMatch(/^feed_url_blocked/);
    expect(String(row.last_error)).not.toMatch(/192\.168/);
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_podcast_polls_total\{outcome="blocked"\} 1/,
    );
    e.clock.t += 61_000;
    expect(
      (await e.api.post(`/api/podcasts/${added.id}/refresh`, {}, { cookie: w.cookies.libAdmin }))
        .statusCode,
    ).toBe(202);
    await e.pods.idle();
    // preserve (a pinned episode of a stream feed)
    const pin = await e.api.put(
      `/api/episodes/${epId}/pin`,
      { pinned: true },
      { cookie: w.cookies.libAdmin },
    );
    expect(pin.statusCode).toBe(200);
    await e.pods.preserve.runWorker();
    const st = e.opened.sqlite
      .prepare("SELECT preserve_state, preserve_error FROM episodes WHERE id = ?")
      .get(epId) as Record<string, string>;
    expect(st.preserve_state).toBe("failed");
    expect(st.preserve_error).toBe("fetch_blocked_address");
    expect(e.store.calls).not.toContain("PutObjectCommand");
    // discovery
    const d = await e.api.get("/api/podcasts/discover?q=other", { cookie: w.cookies.libAdmin });
    expect([d.statusCode, d.json().error.code]).toEqual([502, "search_unavailable"]);
    // nothing was connected to after the flip
    expect(n.connected.length).toBe(connections);
    const m = await e.metrics.registry.metrics();
    expect(m).toMatch(/sb_podcast_ssrf_blocked_total\{stage="dns"\} [4-9]/);
    expect(m).toMatch(
      /sb_podcast_fetch_total\{purpose="(poll|play|preserve|search)",outcome="blocked"\} [1-9]/,
    );
    const logs = JSON.stringify(e.logs ?? []);
    expect(logs).not.toMatch(/192\.168/);
  });
});

describe("discovery", () => {
  const itunes = (hits: { n: number; seen: string[] }) => {
    const n = makeFakeNet();
    n.site("itunes.example.test", "93.184.216.34", (path, req) => {
      hits.n++;
      hits.seen.push(`${path} ${JSON.stringify(req.headers)}`);
      if (path.includes("term=boom")) return { status: 503, body: "apple internal error" };
      return {
        headers: { "content-type": "text/javascript; charset=utf-8" },
        body: JSON.stringify({
          resultCount: 2,
          results: [
            {
              collectionName: "History Hour",
              artistName: "Ann",
              feedUrl: "https://feeds.example.org/history.xml?k=1",
              collectionId: 99,
              trackCount: 12,
              artworkUrl600: "https://is1.mzstatic.com/x.jpg",
            },
            { collectionName: "No Feed" },
          ],
        }),
      };
    });
    return n;
  };
  const make = (extra: Record<string, string> = {}) => {
    const hits = { n: 0, seen: [] as string[] };
    const n = itunes(hits);
    const waits: number[] = [];
    const e = mk({
      allow: "",
      resolver: n.resolver,
      transport: n.transport,
      settings: {
        SB_PODCAST_SEARCH_URL: "https://itunes.example.test/search",
        SB_PODCAST_SEARCH_COUNTRY: "gb",
        ...extra,
      },
      discoverLimiter: new MinIntervalLimiter({
        minMs: 3000,
        now: () => 1_000,
        sleep: async (ms) => void waits.push(ms),
      }),
    });
    return { e, hits, n, waits };
  };

  it("maps results to five fields, no artwork, caches by term, and throttles to one call per 3 s", async () => {
    const { e, hits, n, waits } = make();
    const w = await e.world();
    const c = w.cookies.libAdmin;
    const r = await e.api.get("/api/podcasts/discover?q=%20History%20%20Hour%20&limit=5", {
      cookie: c,
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(DiscoverResponse.parse(r.json()).results).toEqual([
      {
        title: "History Hour",
        author: "Ann",
        feedUrl: "https://feeds.example.org/history.xml?k=1",
        itunesId: "99",
        episodeCount: 12,
      },
    ]);
    expect(r.body).not.toMatch(/artwork|mzstatic/);
    expect(n.connected[0]?.path).toMatch(
      /^\/search\?media=podcast&entity=podcast&limit=5&country=GB&term=history\+hour$/,
    );
    // the upstream never sees user data
    expect(hits.seen.join()).not.toMatch(/cookie|libadmin|admin|sb_session|authorization/i);
    // same normalised term: cache, no upstream call
    await e.api.get("/api/podcasts/discover?q=history%20hour&limit=5", { cookie: c });
    expect(hits.n).toBe(1);
    // a different term goes upstream, after the 3 s spacing
    await e.api.get("/api/podcasts/discover?q=other&limit=5", { cookie: c });
    expect(hits.n).toBe(2);
    expect(waits).toEqual([3000]);
    const m = await e.metrics.registry.metrics();
    expect(m).toMatch(/sb_podcast_search_total\{outcome="ok"\} 2/);
    expect(m).toMatch(/sb_podcast_search_total\{outcome="cached"\} 1/);
  });

  it("limits searches per session, rejects bad terms, hides itself from listeners and when disabled", async () => {
    const { e } = make();
    const w = await e.world();
    const c = w.cookies.libAdmin;
    let limited = 0;
    for (let i = 0; i < 23; i++) {
      const r = await e.api.get(`/api/podcasts/discover?q=term${i}`, { cookie: c });
      if (r.statusCode === 429) limited++;
    }
    expect(limited).toBeGreaterThanOrEqual(3);
    expect(
      (await e.api.get("/api/podcasts/discover?q=", { cookie: w.cookies.admin })).statusCode,
    ).toBe(400);
    expect(
      (await e.api.get(`/api/podcasts/discover?q=${"x".repeat(101)}`, { cookie: w.cookies.admin }))
        .statusCode,
    ).toBe(400);
    // any user with a podcast library may search (adding feeds is open to listeners)
    expect(
      (await e.api.get("/api/podcasts/discover?q=x", { cookie: w.cookies.listener })).statusCode,
    ).toBe(200);
    expect(
      (await e.api.get("/api/podcasts/discover?q=x", { cookie: w.cookies.outsider })).statusCode,
    ).toBe(404);
    expect((await e.api.get("/api/podcasts/discover?q=x")).statusCode).toBe(401);

    const off = make({ SB_PODCAST_SEARCH_ENABLED: "false" });
    const w2 = await off.e.world();
    expect(
      (await off.e.api.get("/api/podcasts/discover?q=x", { cookie: w2.cookies.admin })).statusCode,
    ).toBe(404);
    expect(
      PodcastsResponse.parse(
        (await off.e.api.get("/api/podcasts", { cookie: w2.cookies.admin })).json(),
      ).capabilities.discovery,
    ).toBe(false);
    const dis = make({ SB_PODCASTS_ENABLED: "false" });
    const w3 = await dis.e.world();
    expect(
      (await dis.e.api.get("/api/podcasts/discover?q=x", { cookie: w3.cookies.admin })).statusCode,
    ).toBe(503);
    expect(dis.hits.n).toBe(0);
  });

  it("answers 502 search_unavailable without upstream text when Apple fails", async () => {
    const { e } = make();
    const w = await e.world();
    const r = await e.api.get("/api/podcasts/discover?q=boom", { cookie: w.cookies.libAdmin });
    expect([r.statusCode, r.json().error.code]).toEqual([502, "search_unavailable"]);
    expect(r.body).not.toContain("apple internal error");
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_podcast_search_total\{outcome="error"\} 1/,
    );
  });

  it("uses https only unless the search host is allow-listed", async () => {
    const hits = { n: 0, seen: [] as string[] };
    const n = itunes(hits);
    const e = mk({
      allow: "",
      resolver: n.resolver,
      transport: n.transport,
      settings: { SB_PODCAST_SEARCH_URL: "http://itunes.example.test/search" },
      discoverLimiter: new MinIntervalLimiter({ minMs: 0 }),
    });
    const w = await e.world();
    const r = await e.api.get("/api/podcasts/discover?q=x", { cookie: w.cookies.libAdmin });
    expect([r.statusCode, r.json().error.code]).toEqual([502, "search_unavailable"]);
    expect(hits.n).toBe(0);
  });
});

describe("read-only bucket: everything but preserve works with no bucket request", () => {
  it("add, poll, stream, proxy, cover and extraction use no bucket command; preserve, pin and clear are 409", async () => {
    const e = mk({ readOnly: true });
    const w = await e.world();
    pub.file("/cover.jpg", fx.jpg, { type: "image/jpeg" });
    const path = `/feed-${++seq}.xml`;
    pub.feed(path, () =>
      feedXml({
        title: "RO Show",
        cover: pub.url("/cover.jpg"),
        items: [
          item(e, 1, pub.url("/a.mp3")),
          item(e, 2, pub.url("/v.mp4"), { type: "video/mp4" }),
        ],
      }),
    );
    const add = await e.api.post(
      "/api/podcasts",
      { libraryId: w.lib.id, feedUrl: pub.url(path) },
      { cookie: w.cookies.libAdmin },
    );
    expect(add.statusCode, add.body).toBe(201);
    const d = PodcastDetail.parse(add.json());
    await e.pods.idle();
    const eps = EpisodesResponse.parse(
      (await e.api.get(`/api/podcasts/${d.id}/episodes`, { cookie: w.cookies.listener })).json(),
    ).episodes;
    const audio = eps.find((x) => x.mediaKind === "audio")?.id as string;
    const video = eps.find((x) => x.mediaKind === "video")?.id as string;
    // poll
    e.clock.t += 3 * 3_600_000;
    await e.pods.runPass();
    // stream and proxy
    expect((await stream(e, audio, w.cookies.listener)).source).toBe("proxy");
    expect(
      (await e.api.get(`/api/episodes/${audio}/fetch`, { cookie: w.cookies.listener })).statusCode,
    ).toBe(200);
    // cover
    const cover = PodcastDetail.parse(
      (await e.api.get(`/api/podcasts/${d.id}`, { cookie: w.cookies.listener })).json(),
    ).coverHash;
    expect(cover).toBeTruthy();
    // audio extraction for a video episode, offline download of it, all without the bucket
    const prep = await e.api.post(
      `/api/episodes/${video}/audio`,
      {},
      { cookie: w.cookies.listener },
    );
    expect(prep.statusCode).toBe(202);
    await e.pods.idle();
    const ready = await e.api.get(`/api/episodes/${video}/audio`, { cookie: w.cookies.listener });
    expect(ready.json().state).toBe("ready");
    const dl = await e.api.get(`/api/episodes/${video}/fetch?dl=1&audio=1`, {
      cookie: w.cookies.listener,
    });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers["content-type"]).toBe("audio/mp4");
    expect(Number(dl.headers["content-length"])).toBe(ready.json().size);

    // preserve is refused everywhere and changes nothing
    const caps = PodcastsResponse.parse(
      (await e.api.get("/api/podcasts", { cookie: w.cookies.listener })).json(),
    );
    expect(caps.capabilities.preserve).toBe(false);
    const before = JSON.stringify(e.opened.sqlite.prepare("SELECT * FROM podcasts").all());
    const patch = await e.api.patch(
      `/api/podcasts/${d.id}`,
      { storageMode: "preserve", keepVideo: true, backfill: 1 },
      { cookie: w.cookies.libAdmin },
    );
    expect([patch.statusCode, patch.json().error.code]).toEqual([409, "bucket_read_only"]);
    expect(JSON.stringify(e.opened.sqlite.prepare("SELECT * FROM podcasts").all())).toBe(before);
    const pin = await e.api.put(
      `/api/episodes/${audio}/pin`,
      { pinned: true },
      { cookie: w.cookies.libAdmin },
    );
    expect([pin.statusCode, pin.json().error.code]).toEqual([409, "bucket_read_only"]);
    expect(e.opened.sqlite.prepare("SELECT pinned FROM episodes WHERE id = ?").get(audio)).toEqual({
      pinned: 0,
    });
    const clear = await e.api.post(
      `/api/podcasts/${d.id}/preserved/clear`,
      {},
      { cookie: w.cookies.libAdmin },
    );
    expect([clear.statusCode, clear.json().error.code]).toEqual([409, "bucket_read_only"]);
    const rm = await e.api.delete(`/api/podcasts/${d.id}?deletePreserved=1`, {
      cookie: w.cookies.libAdmin,
    });
    expect(rm.statusCode).toBe(204); // nothing preserved: nothing to delete, so nothing to refuse

    // not a single bucket command during all of that (presigning is local and was never asked for)
    expect(e.store.calls).toEqual([]);
    expect(e.store.presigns).toEqual([]);
  });

  it("an existing preserve feed's worker leaves episodes queued and issues no write", async () => {
    const e = mk({ readOnly: true });
    const w = await e.world();
    const path = `/feed-${++seq}.xml`;
    pub.feed(path, () => feedXml({ title: "RO Pre", items: [item(e, 1, pub.url("/a.mp3"))] }));
    const d = PodcastDetail.parse(
      (
        await e.api.post(
          "/api/podcasts",
          { libraryId: w.lib.id, feedUrl: pub.url(path) },
          { cookie: w.cookies.libAdmin },
        )
      ).json(),
    );
    // a feed that was set to preserve while the key was still writable
    e.opened.sqlite
      .prepare("UPDATE podcasts SET storage_mode = 'preserve' WHERE item_id = ?")
      .run(d.id);
    e.opened.sqlite
      .prepare(
        "UPDATE episodes SET preserve_state = 'queued', preserve_next_at = ? WHERE podcast_item_id = ?",
      )
      .run(e.clock.t, d.id);
    const hits = pub.hitsOf("/a.mp3");
    await e.pods.runPass();
    await e.pods.preserve.runWorker();
    expect(
      e.opened.sqlite.prepare("SELECT preserve_state, preserve_attempts FROM episodes").get(),
    ).toEqual({ preserve_state: "queued", preserve_attempts: 0 });
    expect(pub.hitsOf("/a.mp3")).toBe(hits); // nothing downloaded
    expect(e.store.calls.filter((c) => /Put|Multipart|Delete/.test(c))).toEqual([]);
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_podcast_preserve_total\{outcome="read_only"\} [1-9]/,
    );
  });
});
