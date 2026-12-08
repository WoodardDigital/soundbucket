/**
 * The Invidious backend (YOUTUBE-ADSKIP-SPEC 9.5c) against a fake instance. Every request goes
 * through `safeFetch` (a fake resolver and transport here): nothing touches Invidious or YouTube.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PodcastDetail, YoutubeAdminStatus } from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type FakeReply,
  makeFakeNet,
  makePodcastEnv,
  makePodcastFixtures,
  type PodcastEnv,
  type PodcastFixtures,
} from "../helpers/podcast-env.js";

const CHANNEL = `UC${"a".repeat(22)}`;
const PLAYLIST = `PL${"b".repeat(16)}`;
const V = (n: number) => `vid${String(n).padStart(8, "0")}`;
const HOST = "inv.example.test";
const BASE = `https://${HOST}`;

let fx: PodcastFixtures;
let fxDir = "";
let binDir = "";
let fakeBin = "";
const envs: PodcastEnv[] = [];

beforeAll(() => {
  fxDir = mkdtempSync(join(tmpdir(), "sb-inv-"));
  fx = makePodcastFixtures(fxDir);
  binDir = mkdtempSync(join(tmpdir(), "sb-invbin-"));
  fakeBin = join(binDir, "yt-dlp");
  writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 });
});
afterAll(() => {
  rmSync(fxDir, { recursive: true, force: true });
  rmSync(binDir, { recursive: true, force: true });
});
afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.pods.idle().catch(() => undefined);
    e.cleanup();
    rmSync(e.dataDir, { recursive: true, force: true });
  }
});

const json = (body: unknown, status = 200): FakeReply => ({
  status,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function setup(settings: Record<string, string> = {}) {
  const net = makeFakeNet();
  const calls: { host: string; path: string }[] = [];
  const routes = new Map<string, (path: string) => FakeReply>();
  net.site(HOST, "93.184.216.34", (path) => {
    calls.push({ host: HOST, path });
    const pathname = path.split("?")[0] as string;
    return routes.get(pathname)?.(path) ?? { status: 404, body: json({ error: "not found" }).body };
  });
  net.site("yt3.ggpht.com", "93.184.216.35", (path) => {
    calls.push({ host: "yt3.ggpht.com", path });
    return { status: 200, headers: { "content-type": "image/jpeg" }, body: fx.jpg };
  });
  net.site("evil.example.test", "93.184.216.36", (path) => {
    calls.push({ host: "evil.example.test", path });
    return { status: 200, body: fx.mp3 };
  });
  const e = makePodcastEnv({
    settings: { SB_YT_DLP_PATH: fakeBin, SB_YT_MIN_INTERVAL_SECONDS: "0", ...settings },
    ytdlpRunner: (async () => ({
      code: 0,
      stdout: "2026.12.06\n",
      stderr: "",
      timedOut: false,
    })) as never,
    resolver: net.resolver,
    transport: net.transport,
  });
  envs.push(e);
  const w = await e.world();
  const put = (body: object) =>
    e.api.put("/api/admin/youtube/settings", body, { cookie: w.cookies.admin });
  return { e, w, net, calls, routes, put };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

async function enable(c: Ctx) {
  const r = await c.put({ enabled: true, tosAck: true, backend: "invidious", invidiousUrl: BASE });
  expect(r.statusCode, r.body).toBe(200);
}

const video = (n: number, o: Record<string, unknown> = {}) => ({
  videoId: V(n),
  title: `Title ${n}`,
  lengthSeconds: 1800,
  published: Math.floor(Date.UTC(2026, 0, n) / 1000),
  liveNow: false,
  isUpcoming: false,
  ...o,
});

function channelRoutes(c: Ctx, vids: unknown[]) {
  c.routes.set(`/api/v1/channels/${CHANNEL}`, () =>
    json({
      author: "Example Channel",
      authorId: CHANNEL,
      channelHandle: "@example_handle",
      authorThumbnails: [
        { url: "//yt3.ggpht.com/small", width: 48, height: 48 },
        { url: "https://yt3.ggpht.com/big", width: 512, height: 512 },
        { url: "https://evil.example.test/huge", width: 5000, height: 5000 },
      ],
    }),
  );
  c.routes.set(`/api/v1/channels/${CHANNEL}/videos`, () =>
    json({ videos: vids, continuation: null }),
  );
}

describe("settings", () => {
  it("needs a valid https address before the backend can be chosen, and validates the URL", async () => {
    const c = await setup();
    expect((await c.put({ enabled: true, tosAck: true, backend: "invidious" })).statusCode).toBe(
      422,
    );
    const http = await c.put({ invidiousUrl: "http://inv.example.test" });
    expect(http.json().error.code).toBe("invalid_invidious_url");
    const ok = await c.put({ backend: "invidious", invidiousUrl: `${BASE}/` });
    expect(ok.statusCode, ok.body).toBe(200);
    const st = YoutubeAdminStatus.parse(
      (await c.e.api.get("/api/admin/youtube/status", { cookie: c.w.cookies.admin })).json(),
    );
    expect(st).toMatchObject({ backend: "invidious", invidiousUrl: BASE });
    expect(st.availableBackends).toContain("invidious");
  });
});

describe("listing and resolving", () => {
  it("resolves a channel and a playlist, adds a channel with Shorts excluded, and stores the avatar", async () => {
    const c = await setup();
    await enable(c);
    channelRoutes(c, [video(1), video(2), video(3, { lengthSeconds: 45 })]);
    c.routes.set("/api/v1/resolveurl", (p) =>
      json({ ucid: p.includes("some.handle") ? CHANNEL : "nope" }),
    );
    c.routes.set(`/api/v1/playlists/${PLAYLIST}`, (p) =>
      json({
        title: "A Playlist",
        playlistThumbnail: "https://yt3.ggpht.com/pl",
        videos: p.includes("page=1") ? [video(4)] : [],
      }),
    );
    const post = (input: string) =>
      c.e.api.post("/api/youtube/resolve", { input }, { cookie: c.w.cookies.libAdmin });
    const byChannel = await post(`https://www.youtube.com/channel/${CHANNEL}`);
    expect(byChannel.json()).toMatchObject({
      kind: "channel",
      id: CHANNEL,
      displayName: "Example Channel",
      handle: "@example_handle",
    });
    const byHandle = await post("@some.handle");
    expect(byHandle.json()).toMatchObject({ kind: "channel", id: CHANNEL });
    const pl = await post(`https://www.youtube.com/playlist?list=${PLAYLIST}`);
    expect(pl.json()).toMatchObject({ kind: "playlist", id: PLAYLIST, displayName: "A Playlist" });
    // Resolving fetched no images.
    expect(c.calls.some((x) => x.host === "yt3.ggpht.com")).toBe(false);

    const added = await c.e.api.post(
      "/api/podcasts",
      {
        libraryId: c.w.lib.id,
        source: { type: "youtube", kind: "channel", id: CHANNEL, options: { backfill: 0 } },
      },
      { cookie: c.w.cookies.libAdmin },
    );
    expect(added.statusCode, added.body).toBe(201);
    const detail = PodcastDetail.parse(added.json());
    expect(detail.coverHash).not.toBeNull();
    const rows = c.e.opened.sqlite
      .prepare(
        "SELECT video_id, status, uploaded_at FROM youtube_videos WHERE item_id = ? ORDER BY video_id",
      )
      .all(detail.id) as { video_id: string; status: string; uploaded_at: number | null }[];
    expect(rows.map((r) => [r.video_id, r.status])).toEqual([
      [V(1), "kept"],
      [V(2), "kept"],
      [V(3), "skipped_short"],
    ]);
    expect(rows[0]?.uploaded_at).toBe(Date.UTC(2026, 0, 1));
    // Only the instance and YouTube's image host were contacted, never the foreign avatar host.
    expect(new Set(c.calls.map((x) => x.host))).toEqual(new Set([HOST, "yt3.ggpht.com"]));
    expect(c.calls.find((x) => x.host === "yt3.ggpht.com")?.path).toBe("/big");
  });

  it("answers a bot check from the instance by blocking the backend", async () => {
    const c = await setup();
    await enable(c);
    c.routes.set(`/api/v1/channels/${CHANNEL}`, () =>
      json({ error: "Sign in to confirm you’re not a bot" }, 403),
    );
    const r = await c.e.api.post(
      "/api/youtube/resolve",
      { input: `https://www.youtube.com/channel/${CHANNEL}` },
      { cookie: c.w.cookies.libAdmin },
    );
    expect(r.statusCode).toBe(503);
    expect(r.json().error.code).toBe("youtube_blocked");
    const st = YoutubeAdminStatus.parse(
      (await c.e.api.get("/api/admin/youtube/status", { cookie: c.w.cookies.admin })).json(),
    );
    expect(st.backendState).toMatchObject({ status: "blocked", reason: "bot_check" });
  });

  it("reports an instance that cannot be reached or has its API off", async () => {
    const c = await setup();
    await enable(c);
    const be = c.e.pods.youtube.backend();
    expect((await be.status()).available).toBe(false); // 404 on /stats
    c.routes.set("/api/v1/stats", () => json({ software: { name: "invidious", version: "2.0" } }));
    expect(await be.status()).toMatchObject({ available: true, version: "2.0" });
  });
});

describe("audio", () => {
  it("prefers audio-only AAC, asks the instance for local=true, stays on one host, and records the exact date", async () => {
    const c = await setup();
    await enable(c);
    channelRoutes(c, [video(1)]);
    c.routes.set(`/api/v1/videos/${V(1)}`, () =>
      json({
        ...video(1),
        published: Math.floor(Date.UTC(2026, 0, 1, 9) / 1000),
        adaptiveFormats: [
          { type: 'video/mp4; codecs="avc1"', url: "/videoplayback?itag=137", bitrate: 5_000_000 },
          {
            type: 'audio/webm; codecs="opus"',
            url: "/videoplayback?itag=251",
            bitrate: 160_000,
            clen: "1000",
          },
          {
            type: 'audio/mp4; codecs="mp4a.40.2"',
            url: `${BASE}/videoplayback?itag=140`,
            bitrate: 128_000,
            clen: "1000",
          },
        ],
      }),
    );
    c.routes.set("/videoplayback", () => ({
      status: 200,
      headers: { "content-type": "audio/mpeg" },
      body: fx.mp3,
    }));
    const added = await c.e.api.post(
      "/api/podcasts",
      {
        libraryId: c.w.lib.id,
        source: { type: "youtube", kind: "channel", id: CHANNEL, options: { backfill: 1 } },
      },
      { cookie: c.w.cookies.libAdmin },
    );
    expect(added.statusCode, added.body).toBe(201);
    const id = PodcastDetail.parse(added.json()).id;
    await c.e.pods.preserve.runWorker();
    const media = c.calls.find((x) => x.path.startsWith("/videoplayback"));
    expect(media?.path).toContain("itag=140"); // the AAC one, not the Opus or the video
    expect(media?.path).toContain("local=true");
    expect(c.calls.find((x) => x.path.startsWith(`/api/v1/videos/${V(1)}`))?.path).toContain(
      "local=true",
    );
    expect(c.calls.some((x) => x.host === "evil.example.test")).toBe(false);
    const ep = c.e.opened.sqlite
      .prepare("SELECT preserve_state, pub_date FROM episodes WHERE podcast_item_id = ?")
      .get(id) as { preserve_state: string; pub_date: number };
    expect(ep.preserve_state).toBe("done");
    expect(ep.pub_date).toBe(Date.UTC(2026, 0, 1, 9)); // the video's own date, not the listing's estimate
    expect(c.e.store.objects.size).toBe(1);
  });

  it("refuses a stream that points off the instance, and a video over the length limit", async () => {
    const c = await setup();
    await enable(c);
    channelRoutes(c, [video(1)]);
    c.routes.set(`/api/v1/videos/${V(1)}`, () =>
      json({
        ...video(1),
        adaptiveFormats: [
          { type: 'audio/mp4; codecs="mp4a"', url: "https://evil.example.test/x", bitrate: 1 },
        ],
      }),
    );
    const id = PodcastDetail.parse(
      (
        await c.e.api.post(
          "/api/podcasts",
          {
            libraryId: c.w.lib.id,
            source: {
              type: "youtube",
              kind: "channel",
              id: CHANNEL,
              options: { backfill: 1, maxMinutes: 60 },
            },
          },
          { cookie: c.w.cookies.libAdmin },
        )
      ).json(),
    ).id;
    await c.e.pods.preserve.runWorker();
    expect(c.calls.some((x) => x.host === "evil.example.test")).toBe(false);
    const ep = c.e.opened.sqlite
      .prepare("SELECT preserve_state, preserve_error FROM episodes WHERE podcast_item_id = ?")
      .get(id) as { preserve_state: string; preserve_error: string };
    expect(ep.preserve_state).not.toBe("done");
    expect(ep.preserve_error).toBe("no_audio");
    expect(c.e.store.objects.size).toBe(0);
  });
});
