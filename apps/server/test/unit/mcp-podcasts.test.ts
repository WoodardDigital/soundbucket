import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MEMBER_TOOLS } from "../../src/mcp/tools/member.js";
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

describe("podcast detail, episode notes and refresh", () => {
  it("shows a podcast with its episodes, an episode's notes, and refreshes only for managers", async () => {
    const e = makePodcastEnv({ mcp: {} });
    try {
      const w = await e.world();
      const kit = await makeMcpKit(e);
      pub.feed("/detail-show.xml", () =>
        feedXml({
          title: "Detail Show",
          author: "Bea",
          extra:
            "<description><![CDATA[<p>A show <b>about</b> things &amp; stuff when x &lt; 5 and y &gt; 3</p>]]></description>",
          items: [1, 2, 3].map((n) => ({
            guid: `d${n}`,
            title: `Part ${n}`,
            pubDate: e.clock.t - n * DAY,
            url: pub.url(n % 2 ? "/a.mp3" : "/b.mp3"),
            duration: "0:03",
          })),
        }),
      );
      const adder = await kit.as(w.listener.id, ["library:read", "library:write"]);
      const added = await kit.call(adder.client, "follow_podcast", {
        feedUrl: pub.url("/detail-show.xml"),
      });
      expect(added.isError, added.text).toBe(false);
      const podcastId = added.data.podcastId as string;

      const got = await kit.call(adder.client, "get_podcast", { podcastId, limit: 2 });
      expect(got.isError, got.text).toBe(false);
      expect(got.data.podcast).toMatchObject({
        id: podcastId,
        title: "Detail Show",
        author: "Bea",
        canRefresh: true,
      });
      expect(got.data.podcast.description).toContain("A show about things & stuff");
      expect(got.data.podcast.description).not.toContain("<b>");
      // the stored (already plain) description passes through unchanged, as the app shows it
      expect(got.data.podcast.description).toBe(
        e.pods.queries.getPodcast(
          w.listener.id,
          { libraryIds: [w.lib.id], grants: new Map() } as never,
          podcastId,
        )?.description,
      );
      // library text stays out of the one-line summary
      expect(got.text).toBe("Podcast: 3 episodes.");
      expect(got.data.total).toBe(3);
      expect(got.data.episodes.map((x: { title: string }) => x.title)).toEqual([
        "Part 1",
        "Part 2",
      ]);
      expect(got.data.nextCursor).not.toBeNull();
      const oldest = await kit.call(adder.client, "get_podcast", { podcastId, sort: "oldest" });
      expect(oldest.data.episodes[0].title).toBe("Part 3");

      const episodeId = got.data.episodes[0].id as string;
      const ep = await kit.call(adder.client, "get_episode", { episodeId });
      expect(ep.isError, ep.text).toBe(false);
      expect(ep.data.episode).toMatchObject({ id: episodeId, podcastId, title: "Part 1" });
      expect(ep.data.episode.url).toBe(`${e.publicUrl}/podcasts/${podcastId}`);

      await kit.call(adder.client, "mark_finished", { kind: "episode", id: episodeId });
      const unplayed = await kit.call(adder.client, "get_podcast", {
        podcastId,
        unplayedOnly: true,
      });
      expect(unplayed.data.episodes.map((x: { id: string }) => x.id)).not.toContain(episodeId);

      // the member who added the show may refresh it
      const ref = await kit.call(adder.client, "refresh_podcast", { podcastId });
      expect(ref.isError, ref.text).toBe(false);
      expect(ref.data).toMatchObject({ podcastId, queued: true });

      // another listener sees the show but may not refresh it
      const other = await kit.as(w.noDl.id, ["library:read", "library:write"]);
      const seen = await kit.call(other.client, "get_podcast", { podcastId });
      expect(seen.data.podcast.canRefresh).toBe(false);
      const refused = await kit.call(other.client, "refresh_podcast", { podcastId });
      expect(refused.data.error.code).toBe("forbidden");

      // outsiders get not_found everywhere
      const o = await kit.as(w.outsider.id, ["library:read", "library:write"]);
      expect((await kit.call(o.client, "get_podcast", { podcastId })).data.error.code).toBe(
        "not_found",
      );
      expect((await kit.call(o.client, "get_episode", { episodeId })).data.error.code).toBe(
        "not_found",
      );
      expect((await kit.call(o.client, "refresh_podcast", { podcastId })).data.error.code).toBe(
        "not_found",
      );
      await kit.closeClients();
    } finally {
      await e.pods.idle().catch(() => undefined);
      await e.cleanup();
      rmSync(e.dataDir, { recursive: true, force: true });
    }
  });
});

describe("follow_podcast with a raw feed URL on an admin-write connection", () => {
  const tool = MEMBER_TOOLS.find((x) => x.name === "follow_podcast");
  const ctxFor = (scopes: string[], followed: string[]) => ({
    auth: { scopes, grant: { id: "g1" } },
    user: { id: "u1" },
    audit: () => undefined,
    link: (p: string) => p,
    podcastScope: () => ({ libraryIds: ["lib1"] }),
    media: () => ({
      podcasts: {
        queries: { podcastRef: () => ({}) },
        service: {
          follow: (_u: string, id: string) => followed.push(id),
          requireEnabled: () => undefined,
          add: async () => {
            throw new Error("must not fetch");
          },
        },
      },
    }),
    env: { h: { svc: { rateLimiters: { feedWrite: { hit: () => ({ allowed: true }) } } } } },
  });

  it("refuses feedUrl but still follows by id", async () => {
    expect(tool).toBeDefined();
    const followed: string[] = [];
    const ctx = ctxFor(["library:read", "library:write", "admin:write"], followed);
    await expect(
      tool?.run({ feedUrl: "https://feeds.example/show.xml" } as never, ctx as never),
    ).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("app") });
    const ok = await tool?.run({ podcastId: "p1" } as never, ctx as never);
    expect(ok?.data).toMatchObject({ podcastId: "p1", followed: true });
    expect(followed).toEqual(["p1"]);
  });
});
