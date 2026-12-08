/**
 * Pins what `processEpisode` (podcasts/preserve.ts) does today, written before the skip-segments
 * change touched it (YOUTUBE-ADSKIP-SPEC section 21, "risky code"). These assert existing behaviour
 * only; the one addition of Stage 1 (a `file_hashes` row) is tested in skip-segments.test.ts.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PodcastDetail } from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  feedXml,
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
let fxDir = "";

beforeAll(async () => {
  fxDir = mkdtempSync(join(tmpdir(), "sb-pin-"));
  fx = makePodcastFixtures(fxDir);
  pub = await new Publisher().start();
  pub.file("/a.mp3", fx.mp3).file("/v.mp4", fx.mp4Aac, { type: "video/mp4" });
});
afterAll(async () => {
  await pub.close();
  rmSync(fxDir, { recursive: true, force: true });
});
afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.pods.idle().catch(() => undefined);
    e.cleanup();
    rmSync(e.dataDir, { recursive: true, force: true });
  }
});
const mk = () => {
  const e = makePodcastEnv({});
  envs.push(e);
  return e;
};
type World = Awaited<ReturnType<PodcastEnv["world"]>>;
const sql1 = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).get(...a) as T;
const sqlAll = <T>(e: PodcastEnv, q: string, ...a: unknown[]) =>
  e.opened.sqlite.prepare(q).all(...a) as T[];

async function show(e: PodcastEnv, w: World, url: string, extra: object = {}) {
  const path = `/pin-${++seq}.xml`;
  pub.feed(path, () =>
    feedXml({
      title: "Pin Show",
      items: [{ guid: "g1", title: "Ep 1", pubDate: e.clock.t - DAY, url, duration: "0:03" }],
    }),
  );
  const res = await e.api.post(
    "/api/podcasts",
    { libraryId: w.lib.id, feedUrl: pub.url(path), storageMode: "preserve", backfill: 1, ...extra },
    { cookie: w.cookies.libAdmin },
  );
  expect(res.statusCode, res.body).toBe(201);
  const d = PodcastDetail.parse(res.json());
  const ep = sql1<{ id: string }>(e, "SELECT id FROM episodes WHERE podcast_item_id = ?", d.id);
  return { d, id: ep.id };
}

describe("processEpisode behaviour (pinned)", () => {
  it("commits one files row and marks the episode done, with exact columns", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, pub.url("/a.mp3"));
    await e.pods.preserve.runWorker();
    const f = sql1<Record<string, unknown>>(e, "SELECT * FROM files");
    expect(Object.keys(f).sort()).toEqual(
      [
        "bitrate",
        "channels",
        "codec",
        "duration_ms",
        "etag",
        "first_seen_at",
        "id",
        "key",
        "last_modified",
        "library_id",
        "mime",
        "missing_since",
        "probe_attempted_at",
        "probe_error",
        "probe_status",
        "probed_at",
        "sample_rate",
        "size",
      ].sort(),
    );
    expect(f).toMatchObject({
      library_id: w.lib.id,
      mime: "audio/mpeg",
      codec: "mp3",
      probe_status: "ok",
      probe_error: null,
      missing_since: null,
      probed_at: e.clock.t,
      probe_attempted_at: e.clock.t,
      first_seen_at: e.clock.t,
      size: fx.mp3.length,
    });
    const ep = sql1<Record<string, unknown>>(e, "SELECT * FROM episodes WHERE id = ?", s.id);
    expect(ep).toMatchObject({
      file_id: f.id,
      duration_ms: f.duration_ms,
      preserve_state: "done",
      preserve_error: null,
      preserve_next_at: null,
      retention_expired_at: null,
      updated_at: e.clock.t,
    });
    // the stored object is the downloaded bytes, untouched
    expect(e.store.objects.get(f.key as string)?.body.equals(fx.mp3)).toBe(true);
  });

  it("re-preserving replaces the files row: a new id, the old row gone, one object per row", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, pub.url("/a.mp3"));
    await e.pods.preserve.runWorker();
    const first = sql1<{ id: string; key: string }>(e, "SELECT id, key FROM files");
    e.store.objects.delete(first.key);
    e.opened.sqlite
      .prepare(
        "UPDATE episodes SET preserve_state = 'queued', preserve_attempts = 0, preserve_next_at = NULL WHERE id = ?",
      )
      .run(s.id);
    await e.pods.preserve.runWorker();
    const rows = sqlAll<{ id: string; key: string }>(e, "SELECT id, key FROM files");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).not.toBe(first.id);
    expect(
      sql1<{ file_id: string }>(e, "SELECT file_id FROM episodes WHERE id = ?", s.id).file_id,
    ).toBe(rows[0]?.id);
    expect(e.store.objects.size).toBe(1);
  });

  it("an episode switched to stream before the worker runs is dropped with no upload", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, pub.url("/a.mp3"));
    e.opened.sqlite.prepare("UPDATE podcasts SET storage_mode = 'stream'").run();
    await e.pods.preserve.runWorker();
    expect(e.store.objects.size).toBe(0);
    expect(sql1<{ n: number }>(e, "SELECT count(*) n FROM files").n).toBe(0);
    expect(
      sql1<{ preserve_state: string; preserve_attempts: number; file_id: string | null }>(
        e,
        "SELECT preserve_state, preserve_attempts, file_id FROM episodes WHERE id = ?",
        s.id,
      ),
    ).toEqual({ preserve_state: "none", preserve_attempts: 0, file_id: null });
  });

  it("a full storage allowance fails the episode without a retry and uploads nothing", async () => {
    const e = mk();
    const w = await e.world();
    const s = await show(e, w, pub.url("/a.mp3"));
    const by = sql1<{ added_by: string | null }>(e, "SELECT added_by FROM podcasts").added_by;
    expect(by).toBeTruthy();
    e.opened.sqlite
      .prepare("UPDATE users SET is_admin = 0, max_storage_bytes = 10 WHERE id = ?")
      .run(by);
    e.opened.sqlite.prepare("UPDATE episodes SET preserve_state = 'queued' WHERE id = ?").run(s.id);
    await e.pods.preserve.runWorker();
    const ep = sql1<{ preserve_state: string; preserve_error: string | null }>(
      e,
      "SELECT preserve_state, preserve_error FROM episodes WHERE id = ?",
      s.id,
    );
    expect(ep.preserve_state).toBe("failed");
    expect(ep.preserve_error).toBe("storage_full");
    expect(e.store.objects.size).toBe(0);
    expect(sql1<{ n: number }>(e, "SELECT count(*) n FROM files").n).toBe(0);
  });

  it("a video enclosure is stored as audio-only m4a by default", async () => {
    const e = mk();
    const w = await e.world();
    await show(e, w, pub.url("/v.mp4"));
    await e.pods.preserve.runWorker();
    const f = sql1<{ key: string; mime: string; codec: string }>(e, "SELECT * FROM files");
    expect(f.key.endsWith(".m4a")).toBe(true);
    expect(f.mime).toBe("audio/mp4");
    expect(f.codec).toBe("aac");
  });
});
