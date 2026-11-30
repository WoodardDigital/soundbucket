import type { SmartRules } from "@soundbucket/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./client";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

function stub(status: number, body: unknown) {
  const f = vi.fn(async () => json(status, body));
  vi.stubGlobal("fetch", f);
  return () => {
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    return {
      url,
      method: init.method,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    };
  };
}

afterEach(() => vi.unstubAllGlobals());

const rules: SmartRules = {
  match: "all",
  rules: [{ field: "liked", op: "is", value: true }],
  sort: { field: "added", order: "desc" },
  limit: 100,
};
const summary = {
  id: "p1",
  name: "Mix",
  trackCount: 0,
  durationMs: 0,
  updatedAt: 1,
  kind: "smart",
};
const detail = {
  ...summary,
  createdAt: 1,
  unavailableCount: 0,
  unavailableIds: [],
  tracks: [],
};

describe("likes calls", () => {
  it("likeTrack PUTs and unlikeTrack DELETEs the same path", async () => {
    let seen = stub(200, { liked: true, likedAt: 5 });
    expect(await api.likeTrack("t/1")).toEqual({ liked: true, likedAt: 5 });
    expect(seen()).toMatchObject({ url: "/api/tracks/t%2F1/like", method: "PUT" });
    seen = stub(200, { liked: false });
    expect(await api.unlikeTrack("t1")).toEqual({ liked: false });
    expect(seen()).toMatchObject({ url: "/api/tracks/t1/like", method: "DELETE" });
  });

  it("bulkLike POSTs the ids and the wanted state", async () => {
    const seen = stub(200, { changed: 2, skipped: 0, updatedAt: 9 });
    expect((await api.bulkLike(["a", "b"], true)).changed).toBe(2);
    expect(seen()).toEqual({
      url: "/api/likes",
      method: "POST",
      body: { trackIds: ["a", "b"], liked: true },
    });
  });

  it("listLikes sends sort, order and paging as a query", async () => {
    const seen = stub(200, {
      tracks: [],
      total: 0,
      unavailableCount: 0,
      updatedAt: null,
      durationMs: 0,
    });
    await api.listLikes({ sort: "title", order: "asc", offset: 50, limit: 25 });
    const s = seen();
    expect(s.method).toBe("GET");
    const u = new URL(s.url, "http://x");
    expect(u.pathname).toBe("/api/likes");
    expect(Object.fromEntries(u.searchParams)).toEqual({
      sort: "title",
      order: "asc",
      offset: "50",
      limit: "25",
    });
  });

  it("likeIds GETs /api/likes/ids", async () => {
    const seen = stub(200, { ids: ["a"], updatedAt: 3 });
    expect((await api.likeIds()).ids).toEqual(["a"]);
    expect(seen()).toMatchObject({ url: "/api/likes/ids", method: "GET" });
  });
});

describe("home, radio and system playlists", () => {
  it("musicHome GETs /api/music/home", async () => {
    const seen = stub(200, { rows: [] });
    expect(await api.musicHome()).toEqual({ rows: [] });
    expect(seen()).toMatchObject({ url: "/api/music/home", method: "GET" });
  });

  it("radio POSTs the seed, exclude and session", async () => {
    const seen = stub(200, { tracks: [], session: "s2", seedTitle: "Song" });
    const body = { seed: { type: "track" as const, id: "t1" }, exclude: ["t1"], session: "s1" };
    expect((await api.radio(body)).session).toBe("s2");
    expect(seen()).toEqual({ url: "/api/music/radio", method: "POST", body });
  });

  it("playlists adds system=1 only when asked, and keeps trackId", async () => {
    let seen = stub(200, { playlists: [] });
    await api.playlists();
    expect(seen().url).toBe("/api/playlists");
    seen = stub(200, { playlists: [] });
    await api.playlists(undefined, { system: true });
    expect(seen().url).toBe("/api/playlists?system=1");
    seen = stub(200, { playlists: [] });
    await api.playlists("t1", { system: true });
    expect(seen().url).toBe("/api/playlists?trackId=t1&system=1");
  });
});

describe("smart playlist calls", () => {
  it("createSmartPlaylist POSTs name and rules", async () => {
    const seen = stub(201, { ...detail, skipped: 0 });
    await api.createSmartPlaylist("Mix", rules);
    expect(seen()).toEqual({
      url: "/api/playlists",
      method: "POST",
      body: { name: "Mix", rules },
    });
  });

  it("updatePlaylist PATCHes name and/or rules", async () => {
    const seen = stub(200, summary);
    expect((await api.updatePlaylist("p1", { rules })).id).toBe("p1");
    expect(seen()).toEqual({ url: "/api/playlists/p1", method: "PATCH", body: { rules } });
  });

  it("previewSmartPlaylist POSTs the rules to /preview", async () => {
    const seen = stub(200, { total: 0, tracks: [] });
    expect(await api.previewSmartPlaylist(rules)).toEqual({ total: 0, tracks: [] });
    expect(seen()).toEqual({
      url: "/api/playlists/preview",
      method: "POST",
      body: { rules },
    });
  });

  it("freezePlaylist and reshufflePlaylist POST to their paths", async () => {
    let seen = stub(201, detail);
    await api.freezePlaylist("p1");
    expect(seen()).toMatchObject({ url: "/api/playlists/p1/freeze", method: "POST" });
    seen = stub(200, detail);
    await api.reshufflePlaylist("p1");
    expect(seen()).toMatchObject({ url: "/api/playlists/p1/reshuffle", method: "POST" });
  });
});
