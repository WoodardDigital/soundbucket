import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeMcpKit } from "../helpers/mcp-env.js";
import { feedXml, makePodcastEnv, makePodcastFixtures, Publisher } from "../helpers/podcast-env.js";

const DAY = 86_400_000;
let pub: Publisher;
beforeAll(async () => {
  const fx = makePodcastFixtures();
  pub = await new Publisher().start();
  pub.file("/a.mp3", fx.mp3).file("/b.mp3", fx.mp3b).file("/c.jpg", fx.jpg, { type: "image/jpeg" });
});
afterAll(() => pub.close());

describe("podcast tools", () => {
  it("follows, adds by feed URL through the guarded fetcher, unfollows and marks finished", async () => {
    const e = makePodcastEnv({ mcp: {} });
    try {
      const w = await e.world();
      const kit = await makeMcpKit(e);
      pub.feed("/mcp-show.xml", () =>
        feedXml({
          title: "MCP Show",
          author: "Ann",
          cover: pub.url("/c.jpg"),
          items: [1, 2].map((n) => ({
            guid: `g${n}`,
            title: `Episode ${n}`,
            pubDate: e.clock.t - n * DAY,
            url: pub.url(n % 2 ? "/a.mp3" : "/b.mp3"),
            duration: "0:03",
          })),
        }),
      );

      const m = await kit.as(w.listener.id, ["library:read", "library:write"]);
      const names = await kit.tools(m.client);
      for (const n of ["list_podcasts", "follow_podcast", "unfollow_podcast"]) {
        expect(names).toContain(n);
      }

      const added = await kit.call(m.client, "follow_podcast", {
        feedUrl: pub.url("/mcp-show.xml"),
      });
      expect(added.isError, added.text).toBe(false);
      const podcastId = added.data.podcastId as string;
      expect(added.data).toMatchObject({ followed: true });
      expect(kit.audit("podcast.add").some((a) => a.details?.via === "mcp")).toBe(true);

      const listed = await kit.call(m.client, "list_podcasts");
      expect(listed.data.podcasts[0]).toMatchObject({
        id: podcastId,
        title: "MCP Show",
        followed: true,
      });
      expect(listed.data.newEpisodes.length).toBe(2);

      const found = await kit.call(m.client, "search", { query: "Episode", kinds: ["podcasts"] });
      expect(found.data.episodes.length).toBe(2);

      expect((await kit.call(m.client, "unfollow_podcast", { podcastId })).data).toMatchObject({
        followed: false,
      });
      expect((await kit.call(m.client, "list_podcasts")).data.podcasts).toEqual([]);
      expect(
        (await kit.call(m.client, "list_podcasts", { followedOnly: false })).data.podcasts,
      ).toHaveLength(1);
      expect((await kit.call(m.client, "follow_podcast", { podcastId })).data.followed).toBe(true);

      const episodeId = listed.data.newEpisodes[0].id as string;
      const fin = await kit.call(m.client, "mark_finished", { kind: "episode", id: episodeId });
      expect(fin.data).toMatchObject({ finished: true });
      expect(e.progress.getProgress(w.listener.id, episodeId, "episode")?.isFinished).toBe(true);

      // a feed on a private address is refused by the same SSRF guard as the app
      const ssrf = await kit.call(m.client, "follow_podcast", {
        feedUrl: "http://169.254.169.254/latest/meta-data",
      });
      expect(ssrf.isError).toBe(true);

      // someone without the podcast library sees it as not found
      const o = await kit.as(w.outsider.id, ["library:read", "library:write"]);
      expect((await kit.call(o.client, "follow_podcast", { podcastId })).data.error.code).toBe(
        "not_found",
      );
      expect(
        (await kit.call(o.client, "list_podcasts", { followedOnly: false })).data.podcasts,
      ).toEqual([]);
      await kit.closeClients();
    } finally {
      await e.pods.idle().catch(() => undefined);
      await e.cleanup();
      rmSync(e.dataDir, { recursive: true, force: true });
    }
  });
});
