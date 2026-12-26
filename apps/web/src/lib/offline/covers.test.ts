import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheDetail, cachedDetail } from "../books-cache";
import { forgetSignedOutUser } from "../sign-out";
import { detail } from "../testing/fixtures";
import {
  COVER_CACHE,
  PINNED_COVER_CACHE,
  pinnedCoverUrls,
  prefetchCoverList,
  reconcilePinnedCovers,
} from "./covers";
import { putDownload, putEpisodeDownload, putMusicDownload, resetDbForTests } from "./idb";

/** Just enough of CacheStorage for the cover code: string or Request keys, same-origin paths. */
class FakeCache {
  readonly map = new Map<string, Response>();
  private key(r: RequestInfo | URL): string {
    const u = new URL(
      typeof r === "string" ? r : r instanceof URL ? r.href : r.url,
      "https://sb.test",
    );
    return u.pathname + u.search;
  }
  async match(r: RequestInfo | URL) {
    return this.map.get(this.key(r))?.clone();
  }
  async put(r: RequestInfo | URL, res: Response) {
    this.map.set(this.key(r), res);
  }
  async add(r: RequestInfo | URL) {
    fetched.push(this.key(r));
    this.map.set(this.key(r), new Response("net"));
  }
  async delete(r: RequestInfo | URL) {
    return this.map.delete(this.key(r));
  }
  async keys() {
    return [...this.map.keys()].map((k) => new Request(`https://sb.test${k}`));
  }
}
let stores: Map<string, FakeCache>;
let fetched: string[];

beforeEach(async () => {
  stores = new Map();
  fetched = [];
  vi.stubGlobal("caches", {
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new FakeCache());
      return stores.get(name);
    },
    delete: async (name: string) => stores.delete(name),
  });
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
});
afterEach(() => vi.unstubAllGlobals());

const cover = (id: string, hash: string, size: "thumb" | "full") =>
  `/api/items/${id}/cover?size=${size}&v=${hash}`;

describe("pinned covers of downloads", () => {
  it("download covers go in the pinned cache, copied from the browse cache when there", async () => {
    const browse = (await caches.open(COVER_CACHE)) as unknown as FakeCache;
    await browse.put(cover("b1", "h1", "thumb"), new Response("browsed"));
    await prefetchCoverList([{ id: "b1", coverHash: "h1" }], ["thumb", "full"]);
    const pinned = stores.get(PINNED_COVER_CACHE);
    expect([...(pinned?.map.keys() ?? [])].sort()).toEqual([
      cover("b1", "h1", "full"),
      cover("b1", "h1", "thumb"),
    ]);
    expect(fetched).toEqual([cover("b1", "h1", "full")]); // the thumb came from the browse cache
    expect(await (await pinned?.match(cover("b1", "h1", "thumb")))?.text()).toBe("browsed");
  });

  it("lists the covers every kind of download keeps", () => {
    const urls = pinnedCoverUrls({
      books: [{ detail: { ...detail(), id: "b1", coverHash: "hb" } }],
      music: [
        {
          kind: "playlist",
          snapshot: { id: "p1", tracks: [{ albumId: "a1", coverHash: "ha" }] } as never,
        },
      ],
      episodes: [
        { snapshot: { episode: { podcastId: "pod1" }, coverHash: "hp", showTitle: "" } as never },
      ],
    });
    expect([...urls].sort()).toEqual(
      [
        cover("b1", "hb", "full"),
        cover("b1", "hb", "thumb"),
        cover("a1", "ha", "thumb"),
        cover("pod1", "hp", "full"),
        cover("pod1", "hp", "thumb"),
      ].sort(),
    );
  });

  it("reconcile drops covers no download uses and pins old downloads' covers from the browse cache", async () => {
    await putDownload({
      userId: "uA",
      itemId: "b1",
      status: "complete",
      via: "foreground",
      files: [],
      detail: { ...detail(), id: "b1", coverHash: "hb" },
      bytesTotal: 0,
      addedAt: 1,
    });
    // another account's download on the same device keeps its covers too
    await putMusicDownload({
      userId: "uB",
      kind: "album",
      targetId: "a1",
      status: "complete",
      via: "foreground",
      files: [],
      snapshot: { id: "a1", coverHash: "ha", tracks: [] } as never,
      bytesTotal: 0,
      addedAt: 1,
    });
    await putEpisodeDownload({
      userId: "uA",
      episodeId: "e1",
      status: "complete",
      via: "foreground",
      file: { size: 1, bytesDone: 1, done: true },
      snapshot: { episode: { podcastId: "pod1" }, showTitle: "", coverHash: null } as never,
      bytesTotal: 1,
      audioOnly: true,
      auto: false,
      addedAt: 1,
    });
    const pinned = (await caches.open(PINNED_COVER_CACHE)) as unknown as FakeCache;
    await pinned.put(cover("gone", "x", "thumb"), new Response("old"));
    await pinned.put(cover("a1", "ha", "full"), new Response("a1"));
    const browse = (await caches.open(COVER_CACHE)) as unknown as FakeCache;
    await browse.put(cover("b1", "hb", "thumb"), new Response("b1"));

    await reconcilePinnedCovers();
    expect([...pinned.map.keys()].sort()).toEqual(
      [cover("a1", "ha", "full"), cover("b1", "hb", "thumb")].sort(),
    );
    expect(fetched).toEqual([]); // reconcile never goes to the network
  });

  it("sign-out clears the browse covers and in-memory caches but keeps pinned covers", async () => {
    const browse = (await caches.open(COVER_CACHE)) as unknown as FakeCache;
    await browse.put(cover("b1", "hb", "thumb"), new Response("b1"));
    const pinned = (await caches.open(PINNED_COVER_CACHE)) as unknown as FakeCache;
    await pinned.put(cover("d1", "hd", "thumb"), new Response("d1"));
    cacheDetail({ ...detail(), id: "b1" });

    await forgetSignedOutUser();
    expect(stores.has(COVER_CACHE)).toBe(false);
    expect(stores.get(PINNED_COVER_CACHE)?.map.size).toBe(1);
    expect(cachedDetail("b1")).toBeUndefined();
  });
});
