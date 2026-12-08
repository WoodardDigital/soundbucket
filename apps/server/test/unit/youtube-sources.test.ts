/**
 * YouTube sources (YOUTUBE-ADSKIP-SPEC Stage 2a). Every yt-dlp invocation is faked through the
 * injectable runner, so nothing here starts a process or touches the network or YouTube.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PodcastDetail,
  YoutubeAdminStatus,
  YoutubeConfigResponse,
  YoutubeResolveResponse,
} from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createSecrets, integrationAad } from "../../src/auth/crypto.js";
import { loadConfig } from "../../src/config.js";
import { createSilentLogger } from "../../src/lib/logger.js";
import { createSafeFetch } from "../../src/podcasts/safe-fetch.js";
import { sha256Hex } from "../../src/skip/logic.js";
import { createSponsorBlock } from "../../src/skip/sponsorblock.js";
import { classifyYtdlpFailure } from "../../src/youtube/backend.js";
import { parseYoutubeInput, sourceUrl, YoutubeInputError } from "../../src/youtube/input.js";
import { parseListing, spawnRunner, type YtdlpRequest } from "../../src/youtube/ytdlp.js";
import {
  makeFakeNet,
  makePodcastEnv,
  makePodcastFixtures,
  type PodcastEnv,
  type PodcastFixtures,
} from "../helpers/podcast-env.js";

const CHANNEL = `UC${"a".repeat(22)}`;
const PLAYLIST = `PL${"b".repeat(16)}`;
const V = (n: number) => `vid${String(n).padStart(8, "0")}`; // 11 characters

let fx: PodcastFixtures;
let fxDir = "";
let binDir = "";
let fakeBin = "";
const envs: PodcastEnv[] = [];

beforeAll(() => {
  fxDir = mkdtempSync(join(tmpdir(), "sb-yt-"));
  fx = makePodcastFixtures(fxDir);
  binDir = mkdtempSync(join(tmpdir(), "sb-ytbin-"));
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

/** A fake yt-dlp: answers by the shape of the arguments, records every call. */
class FakeYtdlp {
  calls: string[][] = [];
  /** Listing lines (`id|duration|live|date|title`) per source URL. */
  listing = new Map<string, string[]>();
  /** Fail the acquire of these video ids with this stderr. */
  failAudio = new Map<string, string>();
  /** A snapshot of cookies the runner saw: path, mode and text, at call time. */
  cookies: { path: string; mode: number; text: string }[] = [];
  acquired: string[] = [];
  /** `thumbnails` JSON printed for a source (yt-dlp `%(thumbnails)j`). */
  thumbs: string | null = null;
  /** `upload_date|timestamp` the download writes to the meta file, by video id. */
  meta = new Map<string, string>();

  runner = async (req: YtdlpRequest) => {
    const a = req.args;
    this.calls.push(a);
    const out = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false });
    if (a.includes("--version")) return out("2026.12.06\n");
    const ci = a.indexOf("--cookies");
    if (ci >= 0) {
      const path = a[ci + 1] as string;
      this.cookies.push({
        path,
        mode: statSync(path).mode & 0o777,
        text: readFileSync(path, "utf8"),
      });
    }
    const url = a[a.length - 1] as string;
    const print = a[a.indexOf("--print") + 1] ?? "";
    if (print.startsWith("playlist:")) {
      return out(
        `${CHANNEL}|@example_handle|Example Channel|Example Channel - Videos|${CHANNEL}\n${
          this.thumbs ? `T:${this.thumbs}\n` : ""
        }`,
      );
    }
    if (a.includes("--flat-playlist")) return out(`${(this.listing.get(url) ?? []).join("\n")}\n`);
    const id = /v=([A-Za-z0-9_-]{11})$/.exec(url)?.[1] as string;
    this.acquired.push(id);
    const err = this.failAudio.get(id);
    if (err) return { code: 1, stdout: "", stderr: err, timedOut: false };
    writeFileSync(join(req.dir, `${id}.mp3`), fx.mp3);
    const meta = this.meta.get(id);
    const mi = a.indexOf("--print-to-file");
    if (meta && mi >= 0) writeFileSync(a[mi + 2] as string, meta);
    return out("");
  };
  /** Calls that fetched a video (not listings). */
  get downloads() {
    return this.calls.filter((c) => c.includes("-f"));
  }
}

const line = (id: string, dur: number | "NA", live = "NA", date = "NA", title = `Title ${id}`) =>
  `${id}|${dur}|${live}|${date}|${title}`;

function mk(
  settings: Record<string, string> = {},
  fake = new FakeYtdlp(),
  extra: Partial<Parameters<typeof makePodcastEnv>[0]> = {},
) {
  const e = makePodcastEnv({
    ...extra,
    settings: {
      SB_YT_DLP_PATH: fakeBin,
      SB_YT_MIN_INTERVAL_SECONDS: "0",
      ...settings,
    },
    ytdlpRunner: fake.runner,
  });
  envs.push(e);
  return { e, fake };
}
type World = Awaited<ReturnType<PodcastEnv["world"]>>;
const sqlAll = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).all(...a) as T[];
const sql1 = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).get(...a) as T;

async function enable(e: PodcastEnv, w: World) {
  const res = await e.api.put(
    "/api/admin/youtube/settings",
    { enabled: true, tosAck: true },
    { cookie: w.cookies.admin },
  );
  expect(res.statusCode, res.body).toBe(200);
}

const channelUrl = `https://www.youtube.com/channel/${CHANNEL}/videos`;

async function addChannel(
  e: PodcastEnv,
  w: World,
  options: Record<string, unknown> = {},
  cookie = w.cookies.libAdmin,
) {
  return e.api.post(
    "/api/podcasts",
    {
      libraryId: w.lib.id,
      source: { type: "youtube", kind: "channel", id: CHANNEL, options },
    },
    { cookie },
  );
}

describe("input parsing (our own parser, never a subprocess)", () => {
  it("accepts channels, handles and playlists, and refuses the rest with a code", () => {
    expect(parseYoutubeInput(`https://www.youtube.com/channel/${CHANNEL}`)).toEqual({
      kind: "channel",
      id: CHANNEL,
    });
    expect(parseYoutubeInput("https://www.youtube.com/@some.handle")).toEqual({
      kind: "handle",
      handle: "@some.handle",
    });
    expect(parseYoutubeInput("@some.handle")).toEqual({ kind: "handle", handle: "@some.handle" });
    expect(parseYoutubeInput(`https://www.youtube.com/playlist?list=${PLAYLIST}`)).toEqual({
      kind: "playlist",
      id: PLAYLIST,
    });
    // A watch URL carrying a playlist means the playlist, not the video.
    expect(parseYoutubeInput(`https://www.youtube.com/watch?v=${V(1)}&list=${PLAYLIST}`)).toEqual({
      kind: "playlist",
      id: PLAYLIST,
    });
    const code = (s: string) => {
      try {
        parseYoutubeInput(s);
      } catch (e) {
        return e instanceof YoutubeInputError ? e.code : "other";
      }
      return "none";
    };
    expect(code(`https://www.youtube.com/watch?v=${V(1)}`)).toBe("youtube_video_not_supported");
    expect(code(`https://youtu.be/${V(1)}`)).toBe("youtube_video_not_supported");
    expect(code("https://www.youtube.com/playlist?list=RDabcdefghijk")).toBe(
      "youtube_list_not_supported",
    );
    expect(code("https://www.youtube.com/playlist?list=WL")).toBe("youtube_list_not_supported");
    expect(code("https://www.youtube.com/playlist?list=LL")).toBe("youtube_list_not_supported");
    expect(code("https://example.com/channel/x")).toBe("youtube_host_not_supported");
    expect(code("nonsense")).toBe("youtube_host_not_supported");
  });

  it("lists a channel from its /videos tab, never from the RSS feed", () => {
    expect(sourceUrl("channel", CHANNEL)).toBe(channelUrl);
    expect(sourceUrl("channel", CHANNEL)).not.toContain("feeds/videos.xml");
    expect(sourceUrl("playlist", PLAYLIST)).toBe(
      `https://www.youtube.com/playlist?list=${PLAYLIST}`,
    );
    expect(() => sourceUrl("channel", "not-an-id")).toThrow();
  });

  it("parses flat-playlist output, titles with a pipe included", () => {
    const rows = parseListing(
      [
        line(V(1), 1850, "NA", "20260102", "A | B"),
        "WARNING: noise",
        line(V(2), "NA", "is_live"),
        line(V(1), 5), // a duplicate is dropped
      ].join("\n"),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: V(1), durationMs: 1_850_000, title: "A | B" });
    expect(rows[0]?.uploadedAt).toBe(Date.UTC(2026, 0, 2));
    expect(rows[1]).toMatchObject({ durationMs: null, liveStatus: "live" });
  });
});

describe("failure classification", () => {
  const code = (s: string) => classifyYtdlpFailure(s).code;
  it("maps yt-dlp output to stable codes", () => {
    expect(code("ERROR: [youtube] x: Sign in to confirm you're not a bot. Use --cookies")).toBe(
      "bot_check",
    );
    expect(code("ERROR: HTTP Error 429: Too Many Requests")).toBe("rate_limited");
    expect(code("ERROR: Sign in to confirm your age. This video may be inappropriate")).toBe(
      "video_unavailable",
    );
    expect(code("ERROR: Video unavailable. This video is private")).toBe("video_unavailable");
    expect(code("ERROR: Premieres in 3 hours")).toBe("live_not_ended");
    expect(code("ERROR: Requested format is not available")).toBe("no_audio");
    expect(code("ERROR: Unable to extract player response")).toBe("extractor_broken");
    expect(code("ERROR: Unable to download: connection reset by peer")).toBe("network");
    expect(classifyYtdlpFailure("", { timedOut: true }).code).toBe("timeout");
  });

  it("redacts and caps the stored detail", () => {
    const err = classifyYtdlpFailure(
      `ERROR: bad https://host.example/p?sig=${"s".repeat(400)} Sign in to confirm you're not a bot`,
    );
    expect(err.detail.length).toBeLessThanOrEqual(200);
    expect(err.detail).not.toContain("sig=");
  });
});

describe("the real runner never passes secrets to the child", () => {
  it("rebuilds the environment: no SB_* variable", async () => {
    process.env.SB_SECRET_KEY = "super-secret-value-that-must-not-leak";
    try {
      const dir = mkdtempSync(join(tmpdir(), "sb-env-"));
      const res = await spawnRunner({
        bin: "/usr/bin/env",
        args: [],
        dir,
        timeoutMs: 10_000,
        maxStdoutBytes: 65_536,
      });
      rmSync(dir, { recursive: true, force: true });
      expect(res.code).toBe(0);
      expect(res.stdout).not.toContain("SB_");
      expect(res.stdout).not.toContain("super-secret");
      expect(res.stdout).toContain("HOME=");
    } finally {
      delete process.env.SB_SECRET_KEY;
    }
  });
});

describe("the admin gate: off by default, enabling needs the acknowledgement", () => {
  it("is off by default and makes no yt-dlp call at all", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    const cfg = await e.api.get("/api/youtube/config", { cookie: w.cookies.listener });
    expect(YoutubeConfigResponse.parse(cfg.json())).toEqual({ enabled: false });
    const resolve = await e.api.post(
      "/api/youtube/resolve",
      { input: "@some.handle" },
      { cookie: w.cookies.libAdmin },
    );
    expect(resolve.statusCode).toBe(409);
    expect(resolve.json().error.code).toBe("youtube_disabled");
    const add = await addChannel(e, w);
    expect(add.statusCode).toBe(409);
    expect(add.json().error.code).toBe("youtube_disabled");
    // Not even an admin's "Update now" fetches a yt-dlp release while YouTube is off.
    const upd = await e.api.post(
      "/api/admin/youtube/ytdlp/update",
      {},
      { cookie: w.cookies.admin },
    );
    expect(upd.statusCode).toBe(409);
    expect(upd.json().error.code).toBe("youtube_disabled");
    await e.pods.runPass();
    await e.pods.preserve.runWorker();
    expect(fake.calls).toHaveLength(0);
    expect(sqlAll(e, "SELECT * FROM youtube_sources")).toHaveLength(0);
  });

  it("refuses to enable without tosAck, and for non-admins", async () => {
    const { e } = mk();
    const w = await e.world();
    const noAck = await e.api.put(
      "/api/admin/youtube/settings",
      { enabled: true },
      { cookie: w.cookies.admin },
    );
    expect(noAck.statusCode).toBe(400);
    expect(noAck.json().error.code).toBe("tos_ack_required");
    const member = await e.api.put(
      "/api/admin/youtube/settings",
      { enabled: true, tosAck: true },
      { cookie: w.cookies.libAdmin },
    );
    expect(member.statusCode).toBe(403);
    const st = await e.api.get("/api/admin/youtube/status", { cookie: w.cookies.admin });
    expect(YoutubeAdminStatus.parse(st.json()).enabled).toBe(false);
  });

  it("enables with the acknowledgement, records who and when, and audits it", async () => {
    const { e } = mk();
    const w = await e.world();
    await enable(e, w);
    const ack = JSON.parse(
      sql1<{ value: string }>(e, "SELECT value FROM app_settings WHERE key = 'youtube.tos_ack'")
        .value,
    );
    expect(ack).toEqual({ userId: w.admin.id, at: expect.any(Number) });
    expect(e.auditActions()).toContain("youtube.enabled");
    const cfg = await e.api.get("/api/youtube/config", { cookie: w.cookies.listener });
    expect(cfg.json()).toEqual({ enabled: true });
    // Choosing Invidious needs its address first.
    const inv = await e.api.put(
      "/api/admin/youtube/settings",
      { backend: "invidious" },
      { cookie: w.cookies.admin },
    );
    expect(inv.statusCode).toBe(422);
    expect(inv.json().error.code).toBe("invidious_url_required");
    const off = await e.api.put(
      "/api/admin/youtube/settings",
      { enabled: false },
      { cookie: w.cookies.admin },
    );
    expect(off.statusCode).toBe(200);
    expect(e.auditActions()).toContain("youtube.disabled");
  });

  it("SB_YOUTUBE_DISABLE force-disables whatever the setting says", async () => {
    const { e, fake } = mk({ SB_YOUTUBE_DISABLE: "true" });
    const w = await e.world();
    await enable(e, w);
    const cfg = await e.api.get("/api/youtube/config", { cookie: w.cookies.listener });
    expect(cfg.json()).toEqual({ enabled: false });
    expect((await addChannel(e, w)).statusCode).toBe(409);
    // Only the local `--version` of the admin view; nothing is listed, resolved or downloaded.
    expect(fake.calls.filter((c) => !c.includes("--version"))).toHaveLength(0);
  });
});

describe("who may add a source", () => {
  it("a member who can add podcasts may, an outsider may not, and storage rules still apply", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [line(V(1), 1800)]);
    const resolved = await e.api.post(
      "/api/youtube/resolve",
      { input: `https://www.youtube.com/channel/${CHANNEL}` },
      { cookie: w.cookies.listener },
    );
    expect(resolved.statusCode, resolved.body).toBe(200);
    expect(YoutubeResolveResponse.parse(resolved.json())).toMatchObject({
      kind: "channel",
      id: CHANNEL,
      displayName: "Example Channel",
      handle: "@example_handle",
      alreadyAdded: false,
    });
    expect(fake.downloads).toHaveLength(0); // resolving never downloads
    const out = await e.api.post(
      "/api/youtube/resolve",
      { input: "@some.handle" },
      { cookie: w.cookies.outsider },
    );
    expect([403, 404]).toContain(out.statusCode);
    // The listener has no storage allowance in this world: kept episodes need one.
    const noRoom = await addChannel(e, w, {}, w.cookies.listener);
    expect(noRoom.statusCode).toBe(403);
    expect(noRoom.json().error.code).toBe("no_storage_allowance");
    const ok = await addChannel(e, w);
    expect(ok.statusCode, ok.body).toBe(201);
    const detail = PodcastDetail.parse(ok.json());
    expect(detail.youtube).toMatchObject({
      kind: "channel",
      id: CHANNEL,
      handle: "@example_handle",
    });
    // Adding the same source again names the show that exists.
    const dup = await addChannel(e, w);
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe("already_subscribed");
    // A single video is refused.
    const vid = await e.api.post(
      "/api/youtube/resolve",
      { input: `https://www.youtube.com/watch?v=${V(1)}` },
      { cookie: w.cookies.libAdmin },
    );
    expect(vid.statusCode).toBe(422);
    expect(vid.json().error.code).toBe("youtube_video_not_supported");
  });

  it("caps the number of sources", async () => {
    const { e, fake } = mk({ SB_YT_MAX_SOURCES: "1" });
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [line(V(1), 1800)]);
    expect((await addChannel(e, w)).statusCode).toBe(201);
    const second = await e.api.post(
      "/api/podcasts",
      {
        libraryId: w.lib.id,
        source: { type: "youtube", kind: "playlist", id: PLAYLIST },
      },
      { cookie: w.cookies.libAdmin },
    );
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe("youtube_channel_limit");
  });
});

describe("listing into episodes", () => {
  const listing = [
    line(V(1), 3000, "NA", "20260105"),
    line(V(2), 45, "NA", "20260104", "A Short"), // 45 s: a Short
    line(V(3), 2400, "NA", "20260103"),
    line(V(4), "NA", "is_live", "NA", "Live now"),
    line(V(5), 7200, "NA", "20260101", "Very long"),
    line(V(6), 1500, "NA", "20251231"),
  ];

  it("excludes Shorts by default, lists /videos, and is idempotent with a backfill count", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, listing);
    const res = await addChannel(e, w, { backfill: 2 });
    expect(res.statusCode, res.body).toBe(201);
    const id = PodcastDetail.parse(res.json()).id;
    await e.pods.preserve.idle();

    // The listing asked the /videos tab, never the RSS feed.
    const listCalls = fake.calls.filter((c) => c.includes("--flat-playlist"));
    expect(listCalls.some((c) => c.at(-1) === channelUrl)).toBe(true);
    expect(fake.calls.flat().some((a) => a.includes("feeds/videos.xml"))).toBe(false);
    for (const c of fake.calls.filter((x) => !x.includes("--version"))) {
      expect(c).toContain("--ignore-config");
      expect(c).toContain("--no-exec");
    }

    const videos = sqlAll<{ video_id: string; status: string; is_short: number | null }>(
      e,
      "SELECT video_id, status, is_short FROM youtube_videos WHERE item_id = ? ORDER BY video_id",
      id,
    );
    expect(videos.map((v) => [v.video_id, v.status])).toEqual([
      [V(1), "kept"],
      [V(2), "skipped_short"],
      [V(3), "kept"],
      [V(4), "skipped_live"],
      [V(5), "kept"],
      [V(6), "kept"],
    ]);
    // The Short and the live stream are never episodes.
    const eps = sqlAll<{ guid: string; enclosure_url: string; preserve_state: string }>(
      e,
      "SELECT guid, enclosure_url, preserve_state FROM episodes WHERE podcast_item_id = ? ORDER BY pub_date DESC",
      id,
    );
    expect(eps.map((x) => x.guid)).toEqual([
      `yt:${V(1)}`,
      `yt:${V(3)}`,
      `yt:${V(5)}`,
      `yt:${V(6)}`,
    ]);
    expect(eps[0]?.enclosure_url).toBe(`https://www.youtube.com/watch?v=${V(1)}`);
    // Backfill count 2: exactly the two newest are queued.
    expect(eps.map((x) => x.preserve_state)).toEqual(["done", "done", "none", "none"]);
    expect(fake.acquired.sort()).toEqual([V(1), V(3)]);
    expect(PodcastDetail.parse(res.json()).youtube?.skippedCount).toBe(2);

    // Listing again changes nothing.
    await e.pods.youtube.listSource(id);
    await e.pods.youtube.listSource(id);
    expect(sqlAll(e, "SELECT id FROM episodes WHERE podcast_item_id = ?", id)).toHaveLength(4);
    expect(sqlAll(e, "SELECT 1 FROM youtube_videos WHERE item_id = ?", id)).toHaveLength(6);
    // The generic feed poller never touches a YouTube show.
    expect(
      sql1<{ next_poll_at: number | null }>(
        e,
        "SELECT next_poll_at FROM podcasts WHERE item_id = ?",
        id,
      ).next_poll_at,
    ).toBeNull();
  });

  it("a new upload becomes an episode and is kept on the next listing", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [line(V(1), 3000, "NA", "20260105")]);
    const id = PodcastDetail.parse((await addChannel(e, w, { backfill: 0 })).json()).id;
    fake.listing.set(channelUrl, [
      line(V(7), 2000, "NA", "20260106"),
      line(V(1), 3000, "NA", "20260105"),
    ]);
    await e.pods.youtube.listSource(id);
    await e.pods.preserve.idle();
    const eps = sqlAll<{ guid: string; preserve_state: string }>(
      e,
      "SELECT guid, preserve_state FROM episodes WHERE podcast_item_id = ? ORDER BY pub_date DESC",
      id,
    );
    expect(eps).toEqual([
      { guid: `yt:${V(7)}`, preserve_state: "done" },
      { guid: `yt:${V(1)}`, preserve_state: "none" },
    ]);
  });

  it("the max-length option and the Shorts option are re-evaluated on the next listing", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, listing);
    const id = PodcastDetail.parse(
      (await addChannel(e, w, { backfill: 0, maxMinutes: 60 })).json(),
    ).id;
    const status = (v: string) =>
      sql1<{ status: string }>(
        e,
        "SELECT status FROM youtube_videos WHERE item_id = ? AND video_id = ?",
        id,
        v,
      ).status;
    expect(status(V(5))).toBe("skipped_long");
    // The manager raises the limit and lets Shorts in.
    const patch = await e.api.patch(
      `/api/podcasts/${id}/youtube`,
      { maxMinutes: null, skipShorts: false },
      { cookie: w.cookies.libAdmin },
    );
    expect(patch.statusCode, patch.body).toBe(200);
    await e.pods.youtube.listSource(id);
    expect(status(V(5))).toBe("kept");
    expect(status(V(2))).toBe("kept");
    // A listener may not change the options.
    const denied = await e.api.patch(
      `/api/podcasts/${id}/youtube`,
      { skipShorts: true },
      { cookie: w.cookies.listener },
    );
    expect(denied.statusCode).toBe(403);
  });

  it("a YouTube show cannot be switched to streaming, and its episodes refuse to play until kept", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [
      line(V(1), 3000, "NA", "20260105"),
      line(V(3), 2400, "NA", "20260104"),
    ]);
    const id = PodcastDetail.parse((await addChannel(e, w, { backfill: 0 })).json()).id;
    const stream = await e.api.patch(
      `/api/podcasts/${id}`,
      { storageMode: "stream" },
      { cookie: w.cookies.libAdmin },
    );
    expect(stream.statusCode).toBe(409);
    expect(stream.json().error.code).toBe("youtube_requires_preserve");
    const epRows = sqlAll<{ id: string; guid: string }>(
      e,
      "SELECT id, guid FROM episodes WHERE podcast_item_id = ?",
      id,
    );
    const first = epRows.find((r) => r.guid === `yt:${V(1)}`) as { id: string };
    const other = epRows.find((r) => r.guid === `yt:${V(3)}`) as { id: string };
    // Not downloaded: the "enclosure" is a YouTube page and is never played or fetched.
    for (const path of ["stream", "fetch"]) {
      const r = await e.api.get(`/api/episodes/${other.id}/${path}`, {
        cookie: w.cookies.listener,
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe("youtube_not_ready");
      expect(r.json().error.state).toBe("not_downloaded");
    }
    e.opened.sqlite
      .prepare("UPDATE episodes SET preserve_state = 'queued' WHERE id = ?")
      .run(other.id);
    const r2 = await e.api.get(`/api/episodes/${other.id}/stream`, { cookie: w.cookies.listener });
    expect(r2.json().error.state).toBe("downloading");
    // Pinning keeps it; once the copy exists it plays.
    const pin = await e.api.put(
      `/api/episodes/${first.id}/pin`,
      { pinned: true },
      { cookie: w.cookies.libAdmin },
    );
    expect(pin.statusCode, pin.body).toBeLessThan(300);
    await e.pods.preserve.runWorker();
    const ok = await e.api.get(`/api/episodes/${first.id}/stream`, { cookie: w.cookies.listener });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().fileId).toBeTruthy();
  });
});

describe("preserve through the backend", () => {
  it("fetches the audio with yt-dlp, stores it like any episode and hashes the file", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [line(V(1), 3, "NA", "20260105", "First")]);
    const id = PodcastDetail.parse(
      (await addChannel(e, w, { backfill: 5, skipShorts: false })).json(),
    ).id;
    await e.pods.preserve.runWorker();
    const ep = sql1<{ file_id: string; preserve_state: string; duration_ms: number }>(
      e,
      "SELECT file_id, preserve_state, duration_ms FROM episodes WHERE podcast_item_id = ?",
      id,
    );
    expect(ep.preserve_state).toBe("done");
    expect(ep.file_id).toBeTruthy();
    expect(fake.acquired).toEqual([V(1)]);
    const dl = fake.downloads[0] as string[];
    // The URL was built by the server from the validated id; the safety flags are always there.
    expect(dl.at(-1)).toBe(`https://www.youtube.com/watch?v=${V(1)}`);
    for (const f of [
      "--no-playlist",
      "--no-exec",
      "--ignore-config",
      "--no-cache-dir",
      "--use-extractors",
      "--max-filesize",
    ]) {
      expect(dl).toContain(f);
    }
    expect(dl).not.toContain("--exec");
    expect(dl.join(" ")).not.toContain("--cookies-from-browser");
    expect(dl[dl.indexOf("-f") + 1]).toBe("ba[ext=m4a]/ba/b");
    const stored = [...e.store.objects.keys()].find(
      (k) => k.includes("First") || k.startsWith("podcasts/"),
    );
    expect(stored).toBeTruthy();
    const hash = sql1<{ sha256: string }>(
      e,
      "SELECT sha256 FROM file_hashes WHERE file_id = ?",
      ep.file_id,
    );
    expect(hash.sha256).toMatch(/^[0-9a-f]{64}$/);
    // The job is recorded as done; the metrics saw one ok.
    expect(
      sql1<{ state: string }>(e, "SELECT state FROM youtube_jobs WHERE kind = 'audio'").state,
    ).toBe("done");
    const metrics = await e.metrics.registry.metrics();
    expect(metrics).toMatch(/sb_youtube_jobs_total\{backend="ytdlp_local",outcome="ok"\} 1/);
    expect(metrics).toContain('sb_youtube_backend_up{backend="ytdlp_local"} 1');
  });

  it("spaces downloads out and waits without spending an attempt", async () => {
    const { e, fake } = mk({ SB_YT_MIN_INTERVAL_SECONDS: "30" });
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [
      line(V(1), 3000, "NA", "20260105"),
      line(V(3), 2400, "NA", "20260104"),
    ]);
    const id = PodcastDetail.parse((await addChannel(e, w, { backfill: 2 })).json()).id;
    await e.pods.preserve.runWorker();
    const states = sqlAll<{
      preserve_state: string;
      preserve_attempts: number;
      preserve_error: string | null;
    }>(
      e,
      "SELECT preserve_state, preserve_attempts, preserve_error FROM episodes WHERE podcast_item_id = ? ORDER BY pub_date DESC",
      id,
    );
    expect(fake.downloads).toHaveLength(1);
    expect(states[0]?.preserve_state).toBe("done");
    expect(states[1]).toMatchObject({ preserve_state: "queued", preserve_attempts: 0 });
    // After the gap it goes through.
    e.clock.t += 60_000;
    await e.pods.preserve.runWorker();
    expect(fake.downloads).toHaveLength(2);
  });
});

describe("SponsorBlock is asked about YouTube episodes only", () => {
  it("looks up the kept YouTube video by hash prefix and stores segments on its file", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [line(V(1), 3, "NA", "20260105")]);
    const id = PodcastDetail.parse(
      (await addChannel(e, w, { backfill: 3, skipShorts: false })).json(),
    ).id;
    await e.pods.preserve.runWorker();
    const ep = sql1<{ id: string; file_id: string }>(
      e,
      "SELECT id, file_id FROM episodes WHERE podcast_item_id = ?",
      id,
    );

    // An RSS-style episode with a file but no youtube_videos row must never be looked up.
    expect(e.pods.youtube.skipSource.due(e.clock.t).map((c) => c.videoId)).toEqual([V(1)]);
    expect(e.pods.youtube.skipSource.videoOfEpisode(ep.id)).toEqual({
      videoId: V(1),
      fileId: ep.file_id,
    });

    const net = makeFakeNet();
    const requests: string[] = [];
    net.site("sponsor.example.test", "93.184.216.34", (path) => {
      requests.push(path);
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify([
          {
            videoID: V(1),
            hash: sha256Hex(V(1)),
            segments: [
              {
                UUID: "u1",
                actionType: "skip",
                category: "sponsor",
                segment: [0.5, 1.5],
                votes: 5,
                locked: 0,
                videoDuration: 3,
              },
            ],
          },
        ]),
      };
    });
    const cfg = loadConfig({
      SB_PUBLIC_URL: "https://sb.example.test",
      SB_SECRET_KEY: "x".repeat(40),
      SB_S3_ENDPOINT: "http://127.0.0.1:9000",
      SB_S3_BUCKET: "b",
      SB_S3_ACCESS_KEY_ID: "k",
      SB_S3_SECRET_ACCESS_KEY: "s",
      SB_DATA_DIR: e.dataDir,
      SB_SPONSORBLOCK_URL: "https://sponsor.example.test",
      SB_PODCAST_ALLOW_HOSTS: "",
    }).skip;
    const sb = createSponsorBlock({
      db: e.opened.db,
      fetch: createSafeFetch({
        userAgent: "SoundBucket/test",
        resolver: net.resolver,
        transport: net.transport,
        httpsOnly: true,
      }),
      cfg,
      logger: createSilentLogger(),
      metrics: e.metrics,
      now: () => e.clock.t,
      sleep: async () => undefined,
    });
    sb.setSource(e.pods.youtube.skipSource);
    expect((await sb.runPass()).checked).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toContain(`/api/skipSegments/${sha256Hex(V(1)).slice(0, 4)}?`);
    expect(requests[0]).not.toContain(V(1));
    expect(
      sqlAll<{ start_ms: number; end_ms: number; source: string }>(
        e,
        "SELECT start_ms, end_ms, source FROM media_segments WHERE file_id = ?",
        ep.file_id,
      ),
    ).toEqual([{ start_ms: 500, end_ms: 1500, source: "sponsorblock" }]);
    // Checked now; not due again until its TTL passes.
    expect(e.pods.youtube.skipSource.due(e.clock.t)).toHaveLength(0);
    expect(e.pods.youtube.skipSource.due(e.clock.t + 8 * 86_400_000)).toHaveLength(1);
    // The podcast pass wires the same source, so no extra setup is needed in production.
    expect(typeof e.pods.sponsorblock.runPass).toBe("function");
  });
});

describe("bot checks", () => {
  const BOT =
    "ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies";

  it("blocks the backend, spends no attempt, shows the admin why, and unblocks on request", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [
      line(V(1), 3000, "NA", "20260105"),
      line(V(3), 2400, "NA", "20260104"),
    ]);
    fake.failAudio.set(V(1), BOT);
    fake.failAudio.set(V(3), BOT);
    const id = PodcastDetail.parse((await addChannel(e, w, { backfill: 2 })).json()).id;
    await e.pods.preserve.runWorker();
    const first = sql1<{
      preserve_state: string;
      preserve_attempts: number;
      preserve_error: string;
      preserve_next_at: number;
    }>(
      e,
      "SELECT preserve_state, preserve_attempts, preserve_error, preserve_next_at FROM episodes WHERE guid = ?",
      `yt:${V(1)}`,
    );
    expect(first).toMatchObject({
      preserve_state: "queued",
      preserve_attempts: 0,
      preserve_error: "bot_check",
    });
    expect(first.preserve_next_at).toBeGreaterThan(e.clock.t);
    // While blocked, no further download is started.
    const attemptsBefore = fake.downloads.length;
    e.clock.t = first.preserve_next_at - 1_000;
    await e.pods.preserve.runWorker();
    expect(fake.downloads).toHaveLength(attemptsBefore);

    const st = YoutubeAdminStatus.parse(
      (await e.api.get("/api/admin/youtube/status", { cookie: w.cookies.admin })).json(),
    );
    expect(st.backendState).toMatchObject({
      status: "blocked",
      reason: "bot_check",
      consecutive: 1,
    });
    expect(st.problem).toMatch(/not a bot/i);
    expect(st.recentErrors[0]).toMatchObject({ code: "bot_check" });
    // No title, URL or video id in the error list or the problem line.
    expect(JSON.stringify([st.recentErrors, st.problem])).not.toContain(V(1));
    expect(await e.metrics.registry.metrics()).toContain(
      'sb_youtube_backend_up{backend="ytdlp_local"} 0',
    );
    // The show tells its manager that listing is paused too.
    e.clock.t = first.preserve_next_at - 500;
    await e.pods.youtube.listSource(id);
    const detail = PodcastDetail.parse(
      (await e.api.get(`/api/podcasts/${id}`, { cookie: w.cookies.libAdmin })).json(),
    );
    expect(detail.youtube?.listError).toBe("bot_check");
    // Members who cannot manage the show do not see the error code.
    const member = PodcastDetail.parse(
      (await e.api.get(`/api/podcasts/${id}`, { cookie: w.cookies.listener })).json(),
    );
    expect(member.youtube?.listError).toBeNull();

    // The admin lifts the block; the next attempt runs (and, here, succeeds).
    fake.failAudio.clear();
    const un = await e.api.post("/api/admin/youtube/unblock", {}, { cookie: w.cookies.admin });
    expect(un.statusCode).toBe(200);
    expect(e.auditActions()).toContain("youtube.unblock");
    await e.pods.preserve.runWorker();
    expect(fake.downloads.length).toBeGreaterThan(attemptsBefore);
    expect(
      sql1<{ preserve_state: string }>(
        e,
        "SELECT preserve_state FROM episodes WHERE guid = ?",
        `yt:${V(1)}`,
      ).preserve_state,
    ).toBe("done");
    const after = YoutubeAdminStatus.parse(
      (await e.api.get("/api/admin/youtube/status", { cookie: w.cookies.admin })).json(),
    );
    expect(after.backendState.status).toBe("ok");
    expect(after.problem).toBeNull();
  });

  it("backs off longer with every consecutive block, and gives up after the retry budget", async () => {
    const { e, fake } = mk({ SB_YT_BOT_RETRY_MAX: "2" });
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [line(V(1), 3000, "NA", "20260105")]);
    fake.failAudio.set(V(1), BOT);
    await addChannel(e, w, { backfill: 1 });
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t0 = e.clock.t;
      await e.pods.preserve.runWorker();
      const row = sql1<{
        preserve_state: string;
        preserve_next_at: number | null;
        preserve_error: string;
      }>(
        e,
        "SELECT preserve_state, preserve_next_at, preserve_error FROM episodes WHERE guid = ?",
        `yt:${V(1)}`,
      );
      if (row.preserve_state === "failed") {
        expect(row.preserve_error).toBe("bot_check");
        break;
      }
      waits.push((row.preserve_next_at as number) - t0);
      e.clock.t = row.preserve_next_at as number;
    }
    expect(waits.length).toBeGreaterThanOrEqual(2);
    expect(waits[1] as number).toBeGreaterThan(waits[0] as number);
    expect(
      sql1<{ preserve_state: string }>(
        e,
        "SELECT preserve_state FROM episodes WHERE guid = ?",
        `yt:${V(1)}`,
      ).preserve_state,
    ).toBe("failed");
    expect(
      sql1<{ state: string; error_code: string }>(
        e,
        "SELECT state, error_code FROM youtube_jobs WHERE kind = 'audio'",
      ),
    ).toEqual({ state: "failed", error_code: "bot_check" });
  });

  it("a video that is gone is terminal and marked unavailable, without blocking the backend", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [line(V(1), 3000, "NA", "20260105")]);
    fake.failAudio.set(V(1), "ERROR: [youtube] x: Video unavailable. This video is private");
    const id = PodcastDetail.parse((await addChannel(e, w, { backfill: 1 })).json()).id;
    await e.pods.preserve.runWorker();
    expect(
      sql1<{ preserve_state: string; preserve_error: string }>(
        e,
        "SELECT preserve_state, preserve_error FROM episodes WHERE podcast_item_id = ?",
        id,
      ),
    ).toEqual({ preserve_state: "failed", preserve_error: "video_unavailable" });
    expect(
      sql1<{ status: string }>(e, "SELECT status FROM youtube_videos WHERE item_id = ?", id).status,
    ).toBe("unavailable");
    const st = YoutubeAdminStatus.parse(
      (await e.api.get("/api/admin/youtube/status", { cookie: w.cookies.admin })).json(),
    );
    expect(st.backendState.status).toBe("ok");
    const stream = await e.api.get(
      `/api/episodes/${sql1<{ id: string }>(e, "SELECT id FROM episodes WHERE podcast_item_id = ?", id).id}/stream`,
      { cookie: w.cookies.listener },
    );
    expect(stream.json().error).toMatchObject({
      code: "youtube_not_ready",
      state: "failed",
      reason: "video_unavailable",
    });
  });

  it("a broken extractor degrades the backend and shows the admin plainly", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [line(V(1), 3000, "NA", "20260105")]);
    fake.failAudio.set(V(1), "ERROR: Unable to extract player response");
    await addChannel(e, w, { backfill: 1 });
    await e.pods.preserve.runWorker();
    const st = YoutubeAdminStatus.parse(
      (await e.api.get("/api/admin/youtube/status", { cookie: w.cookies.admin })).json(),
    );
    expect(st.backendState).toMatchObject({ status: "degraded", reason: "extractor_broken" });
    expect(st.problem).toMatch(/update/i);
    // A normal failure: one attempt spent, retried later.
    expect(
      sql1<{ preserve_state: string; preserve_attempts: number }>(
        e,
        "SELECT preserve_state, preserve_attempts FROM episodes WHERE guid = ?",
        `yt:${V(1)}`,
      ),
    ).toEqual({ preserve_state: "queued", preserve_attempts: 1 });
  });
});

describe("cookies are a sealed secret", () => {
  const COOKIES = [
    "# Netscape HTTP Cookie File",
    ".youtube.com\tTRUE\t/\tTRUE\t1893456000\tSID\tSECRET-COOKIE-VALUE-123",
    "",
  ].join("\n");

  it("seals with the integration AAD, never returns or audits the text, and writes a 0600 per-job file", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    const bad = await e.api.put(
      "/api/admin/youtube/cookies",
      { cookies: "not a cookies file" },
      { cookie: w.cookies.admin },
    );
    expect(bad.statusCode).toBe(422);
    const put = await e.api.put(
      "/api/admin/youtube/cookies",
      { cookies: COOKIES },
      { cookie: w.cookies.admin },
    );
    expect(put.statusCode, put.body).toBe(200);
    expect(put.body).not.toContain("SECRET-COOKIE");
    const member = await e.api.put(
      "/api/admin/youtube/cookies",
      { cookies: COOKIES },
      { cookie: w.cookies.listener },
    );
    expect(member.statusCode).toBe(403);

    // At rest: sealed, bound to its row and field.
    const raw = sql1<{ value: string }>(
      e,
      "SELECT value FROM app_settings WHERE key = 'youtube.cookies'",
    ).value;
    expect(raw).not.toContain("SECRET-COOKIE");
    const { sealed } = JSON.parse(raw) as { sealed: string };
    const secrets = createSecrets("x".repeat(40));
    expect(secrets.openCredential(sealed, integrationAad("youtube", "cookies"))).toBe(COOKIES);
    expect(() => secrets.openCredential(sealed, integrationAad("youtube", "secret"))).toThrow();
    expect(() => secrets.openCredential(sealed, integrationAad("other", "cookies"))).toThrow();

    // Nothing returned, logged or audited carries the text.
    const status = await e.api.get("/api/admin/youtube/status", { cookie: w.cookies.admin });
    expect(status.body).not.toContain("SECRET-COOKIE");
    expect(YoutubeAdminStatus.parse(status.json()).cookies.source).toBe("stored");
    const audit = JSON.stringify(sqlAll(e, "SELECT * FROM audit_events"));
    expect(audit).not.toContain("SECRET-COOKIE");
    expect(e.auditActions()).toContain("youtube.cookies");

    // A job gets the cookies in a private 0600 file that does not outlive it.
    fake.listing.set(channelUrl, [line(V(1), 3000, "NA", "20260105")]);
    // Not even through the finish step: gone once yt-dlp exits, before the copy is stored.
    const atUpload: boolean[] = [];
    const upload = e.store.upload.bind(e.store);
    e.store.upload = async (...a: Parameters<typeof upload>) => {
      atUpload.push(...fake.cookies.map((c) => existsSync(c.path)));
      return upload(...a);
    };
    await addChannel(e, w, { backfill: 1 });
    await e.pods.preserve.runWorker();
    expect(fake.cookies.length).toBeGreaterThan(0);
    for (const c of fake.cookies) {
      expect(c.mode).toBe(0o600);
      expect(c.text).toBe(COOKIES);
      expect(existsSync(c.path)).toBe(false);
    }
    expect(atUpload.length).toBeGreaterThan(0);
    expect(atUpload.every((x) => x === false)).toBe(true);

    // Deleting them removes the secret.
    const del = await e.api.delete("/api/admin/youtube/cookies", { cookie: w.cookies.admin });
    expect(del.statusCode).toBe(200);
    expect(sqlAll(e, "SELECT 1 FROM app_settings WHERE key = 'youtube.cookies'")).toHaveLength(0);
  });
});

describe("the update tool and the not-yet backends", () => {
  it("offers all three backends, and starts on the local one", async () => {
    const { e } = mk();
    const w = await e.world();
    await enable(e, w);
    const st = YoutubeAdminStatus.parse(
      (await e.api.get("/api/admin/youtube/status", { cookie: w.cookies.admin })).json(),
    );
    expect(st.availableBackends).toEqual(["ytdlp_local", "ytdlp_remote", "invidious"]);
    expect(st.ytdlp.version).toBe("2026.12.06");
    expect(st.ytdlp.origin).toBe("operator");
    expect(st.ytdlp.autoUpdate).toBe(false);
    const be = await e.pods.youtube.backend();
    expect(be.id).toBe("ytdlp_local");
  });
});

describe("client compatibility: resolve without ?library=", () => {
  it("works with no library (any podcast library the member may add to), and keeps ?library= semantics", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [line(V(1), 1800)]);
    const body = { input: `https://www.youtube.com/channel/${CHANNEL}` };
    const plain = await e.api.post("/api/youtube/resolve", body, { cookie: w.cookies.listener });
    expect(plain.statusCode, plain.body).toBe(200);
    expect(plain.json().alreadyAdded).toBe(false);
    // A member with no podcast library at all is told there is none, not that the input is bad.
    const none = await e.api.post("/api/youtube/resolve", body, { cookie: w.cookies.outsider });
    expect(none.statusCode).toBe(404);
    // With ?library= for a library the member cannot reach: 404, as before.
    const hidden = await e.api.post(`/api/youtube/resolve?library=${w.lib2.id}`, body, {
      cookie: w.cookies.listener,
    });
    expect(hidden.statusCode).toBe(404);
    const scoped = await e.api.post(`/api/youtube/resolve?library=${w.lib.id}`, body, {
      cookie: w.cookies.listener,
    });
    expect(scoped.statusCode, scoped.body).toBe(200);
    // POST /api/podcasts answers the show detail with its `id` (what the clients decode).
    const added = await addChannel(e, w);
    expect(added.statusCode, added.body).toBe(201);
    const detail = PodcastDetail.parse(added.json());
    expect(typeof detail.id).toBe("string");
    expect(added.json().id).toBe(detail.id);
    // Without ?library= the dedupe covers every library the member could add to.
    const again = await e.api.post("/api/youtube/resolve", body, { cookie: w.cookies.libAdmin });
    expect(again.json().alreadyAdded).toBe(true);
    expect(again.json().podcastId).toBe(detail.id);
    expect(YoutubeResolveResponse.parse(again.json()).podcastId).toBe(detail.id);
    expect(plain.json().podcastId).toBeUndefined();
    // Episode list rows carry the copy state.
    const eps = await e.api.get(`/api/podcasts/${detail.id}/episodes`, {
      cookie: w.cookies.libAdmin,
    });
    expect(eps.statusCode, eps.body).toBe(200);
    for (const row of eps.json().episodes) {
      expect(["none", "queued", "running", "done", "failed"]).toContain(row.preserveState);
    }
    const otherLib = await e.api.post("/api/youtube/resolve", body, {
      cookie: w.cookies.otherAdmin,
    });
    expect(otherLib.json().alreadyAdded).toBe(false);
  });
});

describe("artwork and upload dates", () => {
  const AVATAR = "https://yt3.googleusercontent.com/avatar-uncropped=s900";
  const thumbs = JSON.stringify([
    {
      id: "banner_uncropped",
      url: "https://yt3.googleusercontent.com/banner",
      width: 2560,
      height: 424,
    },
    { id: "avatar_uncropped", url: AVATAR, width: 900, height: 900 },
    { id: "evil", url: "https://evil.example/avatar.png", width: 9999, height: 9999 },
  ]);

  it("stores the channel avatar as the show cover, like an RSS cover, fetched by the server", async () => {
    const net = makeFakeNet();
    const seen: string[] = [];
    net.site("yt3.googleusercontent.com", "93.184.216.34", (path) => {
      seen.push(path);
      return { status: 200, headers: { "content-type": "image/jpeg" }, body: fx.jpg };
    });
    const fake = new FakeYtdlp();
    fake.thumbs = thumbs;
    const { e } = mk({}, fake, { resolver: net.resolver, transport: net.transport });
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [line(V(1), 1800)]);
    // Resolving never fetches the image and never hands YouTube's URL to a client.
    const r = await e.api.post(
      "/api/youtube/resolve",
      { input: `https://www.youtube.com/channel/${CHANNEL}` },
      { cookie: w.cookies.libAdmin },
    );
    expect(r.json().cover).toBeNull();
    expect(seen).toHaveLength(0);
    const added = await addChannel(e, w);
    const detail = PodcastDetail.parse(added.json());
    expect(seen).toEqual(["/avatar-uncropped=s900"]); // the avatar, not the banner or the foreign host
    expect(detail.coverHash).toMatch(/^[0-9a-f]+$/);
    expect(
      sql1<{ cover_url: string }>(e, "SELECT cover_url FROM podcasts WHERE item_id = ?", detail.id)
        .cover_url,
    ).toBe(AVATAR);
    const cover = await e.api.get(`/api/items/${detail.id}/cover`, { cookie: w.cookies.libAdmin });
    expect(cover.statusCode).toBe(200);
  });

  it("never follows a cover redirect off YouTube's image hosts, or to plain http", async () => {
    const net = makeFakeNet();
    const evil: string[] = [];
    let hop = 0;
    net.site("yt3.googleusercontent.com", "93.184.216.34", () => {
      hop++;
      const location =
        hop === 1 ? "https://evil.example/a.jpg" : "http://i.ytimg.com/vi/x/hqdefault.jpg";
      return { status: 302, headers: { location }, body: Buffer.alloc(0) };
    });
    for (const host of ["evil.example", "i.ytimg.com"]) {
      net.site(host, "93.184.216.35", (path) => {
        evil.push(`${host}${path}`);
        return { status: 200, headers: { "content-type": "image/jpeg" }, body: fx.jpg };
      });
    }
    const fake = new FakeYtdlp();
    fake.thumbs = thumbs;
    const { e } = mk({}, fake, { resolver: net.resolver, transport: net.transport });
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [line(V(1), 1800)]);
    const added = await addChannel(e, w);
    expect(added.statusCode, added.body).toBe(201);
    expect(PodcastDetail.parse(added.json()).coverHash).toBeNull();
    // A second try (the daily cover retry) meets the http redirect: refused too.
    e.clock.t += 25 * 3_600_000;
    await e.pods.youtube.runPass().catch(() => undefined);
    expect(hop).toBe(2);
    expect(evil).toEqual([]);
  });

  it("only takes images from YouTube's own hosts, and a failed image never fails adding the show", async () => {
    const fake = new FakeYtdlp();
    fake.thumbs = JSON.stringify([{ id: "avatar_uncropped", url: "https://evil.example/a.png" }]);
    const { e } = mk({}, fake);
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [line(V(1), 1800)]);
    const added = await addChannel(e, w);
    expect(added.statusCode, added.body).toBe(201);
    expect(PodcastDetail.parse(added.json()).coverHash).toBeNull();
  });

  it("asks yt-dlp for approximate dates, keeps them, and replaces them with the exact one on download", async () => {
    const { e, fake } = mk();
    const w = await e.world();
    await enable(e, w);
    fake.listing.set(channelUrl, [
      line(V(1), 3000, "NA", "20260105"),
      line(V(2), 2400), // no date at all: the listing-order fallback
    ]);
    // Downloads are held back by a bot check until the test lifts it, so the listing's estimate
    // is what the episodes carry first (the background preserve loop cannot race the assertions).
    const BOT = "ERROR: Sign in to confirm you're not a bot. Use --cookies";
    fake.failAudio.set(V(1), BOT);
    fake.failAudio.set(V(2), BOT);
    fake.meta.set(V(1), "20260103|1767484800"); // 2026-01-04T00:00:00Z, the exact timestamp
    const listCall = () =>
      fake.calls.find((c) => c.includes("--flat-playlist") && c.includes("--playlist-end"));
    const id = PodcastDetail.parse((await addChannel(e, w, { backfill: 2 })).json()).id;
    const args = listCall() as string[];
    expect(args[args.indexOf("--extractor-args") + 1]).toBe("youtubetab:approximate_date");
    const pub = (v: string) =>
      sql1<{ pub_date: number; uploaded_at: number | null; uploaded_exact: number }>(
        e,
        "SELECT ep.pub_date, v.uploaded_at, v.uploaded_exact FROM youtube_videos v JOIN episodes ep ON ep.id = v.episode_id WHERE v.item_id = ? AND v.video_id = ?",
        id,
        v,
      );
    expect(pub(V(1)).pub_date).toBe(Date.UTC(2026, 0, 5));
    expect(pub(V(1)).uploaded_exact).toBe(0);
    expect(pub(V(2)).uploaded_at).toBeNull();
    expect(pub(V(2)).pub_date).toBeLessThanOrEqual(e.clock.t); // fallback, never null
    // A later listing's estimate never moves an existing date.
    fake.listing.set(channelUrl, [
      line(V(1), 3000, "NA", "20260110"),
      line(V(2), 2400, "NA", "20260108"),
    ]);
    await e.pods.youtube.listSource(id);
    expect(pub(V(1)).pub_date).toBe(Date.UTC(2026, 0, 5));
    // A video that had no date takes the first one a listing gives.
    expect(pub(V(2)).pub_date).toBe(Date.UTC(2026, 0, 8));
    // The download carries the exact date.
    fake.failAudio.clear();
    await e.pods.idle();
    e.pods.youtube.unblock();
    await e.pods.preserve.runWorker();
    expect(pub(V(1))).toMatchObject({
      pub_date: 1767484800000,
      uploaded_at: 1767484800000,
      uploaded_exact: 1,
    });
    fake.listing.set(channelUrl, [line(V(1), 3000, "NA", "20260120")]);
    await e.pods.youtube.listSource(id);
    expect(pub(V(1)).pub_date).toBe(1767484800000);
  });
});
