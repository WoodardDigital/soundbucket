import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EpisodesResponse, PodcastDetail, ShareOut } from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { BuildFn, ClipSource } from "../../src/shares/clip.js";
import { feedXml, makePodcastEnv, type PodcastEnv, Publisher } from "../helpers/podcast-env.js";

let pub: Publisher;
let mp3: Buffer;
const envs: PodcastEnv[] = [];
let seq = 0;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "sb-share-ep-"));
  const f = join(dir, "long.mp3");
  const r = spawnSync("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=300:duration=12",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "32k",
    f,
  ]);
  if (r.status !== 0) throw new Error("ffmpeg is needed for the episode fixtures");
  mp3 = readFileSync(f);
  rmSync(dir, { recursive: true, force: true });
  pub = await new Publisher().start();
  pub.file("/long.mp3", mp3).file("/junk.mp3", Buffer.alloc(4000, 9));
});
afterAll(async () => {
  await pub.close();
});
afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.pods.idle().catch(() => undefined);
    await e.shares.idle();
    e.cleanup();
    rmSync(e.dataDir, { recursive: true, force: true });
  }
});

interface Seen {
  source: ClipSource;
  startMs: number;
  endMs: number;
  /** For a downloaded file: did it exist when ffmpeg would have run, and its first bytes. */
  existed: boolean | null;
  head: number[] | null;
}

function mk(o: Parameters<typeof makePodcastEnv>[0] = {}) {
  const seen: Seen[] = [];
  const build: BuildFn = async (source, startMs, endMs, out) => {
    seen.push({
      source,
      startMs,
      endMs,
      existed: source.kind === "file" ? existsSync(source.path) : null,
      head: source.kind === "file" ? [...readFileSync(source.path).subarray(0, 3)] : null,
    });
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, Buffer.alloc(9000, 1));
    return { ok: true, bytes: 9000 };
  };
  const e = makePodcastEnv({ ...o, shares: { build, waitMs: 3000, ...o.shares } });
  envs.push(e);
  return { e, seen };
}

async function show(e: PodcastEnv, cookie: string, libraryId: string, extra: object = {}) {
  const path = `/feed-${++seq}.xml`;
  pub.feed(path, () =>
    feedXml({
      title: "Show <b>One</b>",
      items: [
        {
          guid: "g1",
          title: "Long one",
          pubDate: e.clock.t - 1000,
          url: pub.url("/long.mp3"),
          duration: "0:12",
        },
        {
          guid: "g2",
          title: "Junk",
          pubDate: e.clock.t - 2000,
          url: pub.url("/junk.mp3"),
          duration: "0:12",
        },
      ],
    }),
  );
  const res = await e.api.post(
    "/api/podcasts",
    { libraryId, feedUrl: pub.url(path), ...extra },
    { cookie },
  );
  expect(res.statusCode, res.body).toBe(201);
  const d = PodcastDetail.parse(res.json());
  const eps = EpisodesResponse.parse(
    (await e.api.get(`/api/podcasts/${d.id}/episodes`, { cookie })).json(),
  ).episodes;
  return { d, by: (t: string) => eps.find((x) => x.title === t) as (typeof eps)[number] };
}

const body = (id: string, startMs = 2000, endMs = 9000) => ({
  kind: "episode",
  id,
  startMs,
  endMs,
});

describe("sharing an episode", () => {
  it("downloads a stream-only episode through SafeFetch, cuts the local copy, and deletes it", async () => {
    const { e, seen } = mk();
    const w = await e.world();
    const s = await show(e, w.cookies.libAdmin, w.lib.id);
    const ep = s.by("Long one");
    const before = pub.hitsOf("/long.mp3");
    const r = await e.api.post("/api/shares", body(ep.id), { cookie: w.cookies.listener });
    expect(r.statusCode, r.body).toBe(201);
    const out = ShareOut.parse(r.json());
    expect(out).toMatchObject({
      kind: "episode",
      title: "Long one",
      subtitle: "Show <b>One</b>",
      state: "ready",
      startMs: 2000,
      endMs: 9000,
    });
    expect(pub.hitsOf("/long.mp3")).toBe(before + 1);
    // ffmpeg is only ever given a local file this server wrote (an ID3 mp3), never a publisher URL
    expect(seen).toHaveLength(1);
    const used = seen[0] as Seen;
    expect(used.source.kind).toBe("file");
    if (used.source.kind !== "file") throw new Error("unreachable");
    expect(used.source.path).not.toMatch(/^https?:/);
    expect(used.source.path).toMatch(/\/shares\/job-[^/]+\/[^/]+\.part$/);
    expect(used.source.demuxer).toBe("mp3");
    expect(used.existed).toBe(true);
    expect([used.startMs, used.endMs]).toEqual([2000, 9000]);
    // the download is gone afterwards
    expect(existsSync(used.source.path)).toBe(false);
    // the fetch was an outbound podcast fetch (and so subject to the SSRF policy)
    expect(await e.metrics.registry.metrics()).toMatch(
      /sb_podcast_fetch_total\{purpose="extract",outcome="ok"\} 1/,
    );
  });

  it("marks a download that is not audio as unsupported, and cleans up", async () => {
    const { e, seen } = mk();
    const w = await e.world();
    const s = await show(e, w.cookies.libAdmin, w.lib.id);
    const r = await e.api.post("/api/shares", body(s.by("Junk").id), {
      cookie: w.cookies.listener,
    });
    expect(ShareOut.parse(r.json())).toMatchObject({
      state: "failed",
      failure: "unsupported_audio",
    });
    expect(seen).toHaveLength(0);
    const work = join(e.shares.tmpDir, "shares");
    expect(existsSync(work) ? readdirSync(work) : []).toEqual([]);
  });

  it("is stopped by the SSRF policy when the enclosure points at a private address", async () => {
    const { e, seen } = mk();
    const w = await e.world();
    const s = await show(e, w.cookies.libAdmin, w.lib.id);
    const ep = s.by("Long one");
    e.opened.sqlite
      .prepare("UPDATE episodes SET enclosure_url = ? WHERE id = ?")
      .run("http://10.255.255.1/x.mp3", ep.id);
    const r = await e.api.post("/api/shares", body(ep.id), { cookie: w.cookies.listener });
    expect(ShareOut.parse(r.json())).toMatchObject({
      state: "failed",
      failure: "source_unavailable",
    });
    expect(seen).toHaveLength(0);
  });

  it("uses a stored copy through the store, and the member's scope hides foreign episodes", async () => {
    const { e, seen } = mk();
    const w = await e.world();
    const s = await show(e, w.cookies.libAdmin, w.lib.id, { storageMode: "preserve", backfill: 2 });
    await e.pods.preserve.runWorker();
    const ep = s.by("Long one");
    const before = pub.hitsOf("/long.mp3");
    const r = await e.api.post("/api/shares", body(ep.id), { cookie: w.cookies.listener });
    expect(r.statusCode, r.body).toBe(201);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.source.kind).toBe("store");
    expect(pub.hitsOf("/long.mp3")).toBe(before); // nothing was fetched from the publisher
    // outsiders and non-podcast scopes get a 404
    expect(
      (await e.api.post("/api/shares", body(ep.id), { cookie: w.cookies.outsider })).statusCode,
    ).toBe(404);
    expect(
      (
        await e.api.post(
          "/api/shares",
          { ...body(ep.id), kind: "track" },
          { cookie: w.cookies.listener },
        )
      ).statusCode,
    ).toBe(404);
    // the cap of an episode is 5 minutes and the shortest clip is 5 s
    const tooShort = await e.api.post("/api/shares", body(ep.id, 0, 3000), {
      cookie: w.cookies.listener,
    });
    expect(tooShort.json().error.code).toBe("invalid_range");
    // the episode is 12 s long: the end is clamped to it
    const clamped = await e.api.post("/api/shares", body(ep.id, 3000, 60_000), {
      cookie: w.cookies.listener,
    });
    expect(ShareOut.parse(clamped.json()).endMs).toBe(12_000);
  });

  it("pins the mp4 demuxer for a stored copy that is a video", async () => {
    const { e, seen } = mk();
    const w = await e.world();
    const s = await show(e, w.cookies.libAdmin, w.lib.id, { storageMode: "preserve", backfill: 2 });
    await e.pods.preserve.runWorker();
    const ep = s.by("Long one");
    e.opened.sqlite
      .prepare(
        "UPDATE files SET key = ?, mime = 'video/mp4' WHERE id = (SELECT file_id FROM episodes WHERE id = ?)",
      )
      .run("podcasts/show/ep.mp4", ep.id);
    const r = await e.api.post("/api/shares", body(ep.id), { cookie: w.cookies.listener });
    expect(r.statusCode, r.body).toBe(201);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.source).toMatchObject({
      kind: "store",
      key: "podcasts/show/ep.mp4",
      extHint: ".m4a",
    });
  });

  it("never fetches a YouTube episode's page: it needs its copy first", async () => {
    const { e, seen } = mk();
    const w = await e.world();
    const s = await show(e, w.cookies.libAdmin, w.lib.id);
    const ep = s.by("Long one");
    // mark it as sourced from YouTube (no copy)
    const cols = e.opened.sqlite.prepare("PRAGMA table_info(youtube_videos)").all() as {
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }[];
    const row: Record<string, unknown> = { episode_id: ep.id };
    for (const c of cols) {
      if (c.name in row || !c.notnull || c.dflt_value !== null) continue;
      row[c.name] = c.type.toLowerCase().includes("int") ? 1 : `yt-${c.name}`;
    }
    e.opened.sqlite.pragma("foreign_keys = OFF");
    e.opened.sqlite
      .prepare(
        `INSERT INTO youtube_videos (${Object.keys(row).join(",")}) VALUES (${Object.keys(row)
          .map(() => "?")
          .join(",")})`,
      )
      .run(...Object.values(row));
    e.opened.sqlite.pragma("foreign_keys = ON");
    const before = pub.hitsOf("/long.mp3");
    const r = await e.api.post("/api/shares", body(ep.id), { cookie: w.cookies.listener });
    expect(ShareOut.parse(r.json())).toMatchObject({
      state: "failed",
      failure: "source_unavailable",
    });
    expect(seen).toHaveLength(0);
    expect(pub.hitsOf("/long.mp3")).toBe(before);
  });
});
