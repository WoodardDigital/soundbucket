import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { PodcastDetail } from "@soundbucket/api";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PodcastEnv } from "../../src/podcasts/env.js";
import { refreshCover } from "../../src/podcasts/poller.js";
import {
  feedXml,
  makePodcastEnv,
  makePodcastFixtures,
  type PodcastFixtures,
  Publisher,
} from "../helpers/podcast-env.js";

/**
 * Regression: a feed whose cover is a WebP (what megaphone.imgix.net serves) must end up with a
 * cover. Every false return of `refreshCover` must say why, without the URL.
 */
let pub: Publisher;
let fx: PodcastFixtures;
const envs: ReturnType<typeof makePodcastEnv>[] = [];

beforeAll(async () => {
  fx = makePodcastFixtures();
  pub = await new Publisher().start();
  pub.file("/cover.webp", fx.webp, { type: "image/webp" });
  pub.file("/a.mp3", fx.mp3);
  pub.feed("/webp-feed.xml", () =>
    feedXml({
      title: "Webp Show",
      author: "Ann",
      cover: pub.url("/cover.webp"),
      items: [
        {
          guid: "g1",
          title: "One",
          pubDate: Date.parse("2026-01-01T00:00:00Z"),
          url: pub.url("/a.mp3"),
          duration: "0:03",
        },
      ],
    }),
  );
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

describe("podcast cover art", () => {
  it("stores a WebP cover from the feed on add", async () => {
    const e = makePodcastEnv();
    envs.push(e);
    const w = await e.world();
    const res = await e.api.post(
      "/api/podcasts",
      { libraryId: w.lib.id, feedUrl: pub.url("/webp-feed.xml") },
      { cookie: w.cookies.libAdmin },
    );
    expect(res.statusCode, res.body).toBe(201);
    const id = PodcastDetail.parse(res.json()).id;
    await e.pods.idle();
    const detail = PodcastDetail.parse(
      (await e.api.get(`/api/podcasts/${id}`, { cookie: w.cookies.libAdmin })).json(),
    );
    expect(detail.coverHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("refreshCover reports why it kept no cover", () => {
  const secretUrl = "https://megaphone.imgix.net/podcasts/cover.jpg?token=SECRET-TOKEN-123";

  function fakeEnv(fetch: (...args: unknown[]) => Promise<unknown>) {
    const warn = vi.fn();
    const env = {
      fetch,
      logger: { warn, error: vi.fn(), info: vi.fn(), debug: vi.fn() },
      tools: { ffmpegPath: "ffmpeg", timeoutMs: 1000 },
      dirs: { art: mkdtempSync(join(tmpdir(), "sb-cov-test-")) },
      version: "test",
      now: () => 0,
    } as unknown as PodcastEnv;
    return { env, warn };
  }

  const expectOneWarning = (warn: ReturnType<typeof vi.fn>, reason: string) => {
    expect(warn).toHaveBeenCalledTimes(1);
    const [fields, message] = warn.mock.calls[0] as [Record<string, unknown>, string];
    expect(message).toBe("podcast cover fetch failed");
    expect(fields.reason).toBe(reason);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET-TOKEN-123");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("?token");
  };

  it("a non-200 status", async () => {
    const { env, warn } = fakeEnv(async () => ({
      status: 404,
      headers: {},
      body: Readable.from([]),
      destroy: () => undefined,
    }));
    expect(await refreshCover(env, "item-1", secretUrl)).toBe(false);
    expectOneWarning(warn, "upstream_status");
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ status: 404 });
  });

  it("a 200 whose body is not an image", async () => {
    const { env, warn } = fakeEnv(async () => ({
      status: 200,
      headers: { "content-type": "text/html" },
      body: Readable.from([Buffer.from("<html>not an image at all</html>")]),
      destroy: () => undefined,
    }));
    expect(await refreshCover(env, "item-1", secretUrl)).toBe(false);
    expectOneWarning(warn, "not_an_image");
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ contentType: "text/html" });
  });

  it("a fetch that fails outright", async () => {
    const { env, warn } = fakeEnv(async () => {
      throw new Error("connect_failed (megaphone.imgix.net)");
    });
    expect(await refreshCover(env, "item-1", secretUrl)).toBe(false);
    expectOneWarning(warn, "error");
  });
});
