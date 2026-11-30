import { beforeEach, describe, expect, it, vi } from "vitest";
import { album, playlist, track } from "../testing/music-fixtures";
import { bodyResponse, bytes, FakeDir } from "../testing/opfs-fake";
import type { FgDeps } from "./foreground";
import {
  getMusicDownload,
  listMusicDownloads,
  type MusicDownloadRecord,
  putMusicDownload,
  resetDbForTests,
} from "./idb";
import type { BgApiLike } from "./manager";
import {
  combinedBytes,
  doneTrackIds,
  downloadedTracks,
  isStale,
  MusicDownloadManager,
  type MusicManagerDeps,
  planAlbumDownload,
  planPlaylistDownload,
  unsharedTrackIds,
} from "./music-downloads";
import {
  finalizeTrackPart,
  openTrackPart,
  removeTrack,
  removeTrackPart,
  setRootProvider,
  trackFile,
  trackPartSize,
} from "./opfs";

const T = (id: string, over = {}) => track({ id, ...over });

function rec(
  kind: "album" | "playlist",
  targetId: string,
  tracks: ReturnType<typeof T>[],
  doneIds: string[] = tracks.map((t) => t.id),
  over: Partial<MusicDownloadRecord> = {},
): MusicDownloadRecord {
  return {
    userId: "u1",
    kind,
    targetId,
    status: "complete",
    via: "foreground",
    files: tracks.map((t) => ({
      trackId: t.id,
      size: t.size,
      bytesDone: doneIds.includes(t.id) ? t.size : 0,
      done: doneIds.includes(t.id),
    })),
    snapshot: kind === "album" ? album(targetId, tracks) : playlist(targetId, tracks),
    bytesTotal: tracks.reduce((s, t) => s + t.size, 0),
    addedAt: 1,
    ...over,
  };
}

describe("planning", () => {
  it("an album plans every track and marks files already on disk done", () => {
    const a = album("a", [T("t1"), T("t2"), T("t3", { canDownload: false })]);
    const p = planAlbumDownload(a, new Set(["t2"]));
    expect(p.files.map((f) => [f.trackId, f.done])).toEqual([
      ["t1", false],
      ["t2", true],
      ["t3", false],
    ]);
    expect(p.toFetch.map((t) => t.id)).toEqual(["t1", "t3"]);
    expect(p.alreadyPresent).toBe(1);
    expect(p.skippedNoDownload).toBe(0);
  });

  it("a playlist skips non-downloadable tracks and counts them", () => {
    const pl = playlist("p", [T("t1"), T("t2", { canDownload: false }), T("t3")]);
    const p = planPlaylistDownload(pl);
    expect(p.files.map((f) => f.trackId)).toEqual(["t1", "t3"]);
    expect(p.skippedNoDownload).toBe(1);
    expect(p.bytesTotal).toBe(2000);
  });

  it("a non-downloadable track already on disk is not skipped and not fetched again", () => {
    const pl = playlist("p", [T("t1", { canDownload: false })]);
    const p = planPlaylistDownload(pl, new Set(["t1"]));
    expect(p.files).toHaveLength(1);
    expect(p.toFetch).toHaveLength(0);
  });

  it("duplicates in a list are planned once", () => {
    const p = planPlaylistDownload(playlist("p", [T("t1"), T("t1")]));
    expect(p.files).toHaveLength(1);
  });
});

describe("stale snapshots", () => {
  it("a playlist is stale when the server updatedAt is newer", () => {
    const r = rec("playlist", "p", [T("t1")]);
    expect(isStale(r, playlist("p", [T("t1")], { updatedAt: 100 }))).toBe(false);
    expect(isStale(r, playlist("p", [T("t1")], { updatedAt: 101 }))).toBe(true);
  });
  it("Liked Songs (a playlist-shaped snapshot) is stale by updatedAt", () => {
    const snap = playlist("liked", [T("t1")], {
      kind: "liked",
      name: "Liked Songs",
      updatedAt: 50,
    });
    const r = rec("playlist", "liked", [T("t1")], undefined, { snapshot: snap });
    expect(isStale(r, playlist("liked", [T("t1")], { kind: "liked", updatedAt: 50 }))).toBe(false);
    expect(isStale(r, playlist("liked", [T("t1")], { kind: "liked", updatedAt: 51 }))).toBe(true);
  });
  it("a smart playlist is stale by contentHash, not updatedAt", () => {
    const snap = playlist("s", [T("t1")], { kind: "smart", contentHash: "h1", updatedAt: 10 });
    const r = rec("playlist", "s", [T("t1")], undefined, { snapshot: snap });
    const same = playlist("s", [T("t1")], { kind: "smart", contentHash: "h1", updatedAt: 99 });
    const moved = playlist("s", [T("t2")], { kind: "smart", contentHash: "h2", updatedAt: 10 });
    expect(isStale(r, same)).toBe(false);
    expect(isStale(r, moved)).toBe(true);
  });
  it("an album is stale when its track set changed", () => {
    const r = rec("album", "a", [T("t1"), T("t2")]);
    expect(isStale(r, album("a", [T("t2"), T("t1")]))).toBe(false);
    expect(isStale(r, album("a", [T("t1")]))).toBe(true);
    expect(isStale(r, album("a", [T("t1"), T("t3")]))).toBe(true);
  });
});

describe("shared file ownership", () => {
  const a = rec("album", "a", [T("t1"), T("t2"), T("t3")]);
  const p = rec("playlist", "p", [T("t2"), T("t9")]);

  it("removing an album frees only files no other record lists", () => {
    expect(unsharedTrackIds([a, p], a).sort()).toEqual(["t1", "t3"]);
    expect(unsharedTrackIds([a, p], p).sort()).toEqual(["t9"]);
  });

  it("another user's record does not keep a file alive", () => {
    const other = { ...p, userId: "u2" };
    expect(unsharedTrackIds([a, other], a).sort()).toEqual(["t1", "t2", "t3"]);
  });

  it("a record that lists a file it has not fetched yet still needs it", () => {
    const pending = rec("playlist", "p", [T("t2")], []);
    expect(unsharedTrackIds([a, pending], a).sort()).toEqual(["t1", "t3"]);
  });

  it("done ids and combined bytes count a shared file once", () => {
    expect([...doneTrackIds([a, p])].sort()).toEqual(["t1", "t2", "t3", "t9"]);
    expect(combinedBytes([a, p])).toBe(4000);
  });
});

describe("virtual Downloaded list", () => {
  it("is de-duplicated, only complete records, ordered by album, disc, number", () => {
    const x1 = T("x1", { albumId: "B", albumTitle: "Beta", disc: 1, number: 2 });
    const x2 = T("x2", { albumId: "B", albumTitle: "Beta", disc: 2, number: 1 });
    const x3 = T("x3", { albumId: "B", albumTitle: "Beta", disc: 1, number: 1 });
    const y1 = T("y1", { albumId: "A", albumTitle: "Alpha", disc: 1, number: 5 });
    const albumB = rec("album", "B", [x1, x2, x3]);
    const albumA = rec("album", "A", [y1]);
    const pl = rec("playlist", "p", [x1, y1]); // shares tracks
    const partial = rec("album", "C", [T("z1")], [], { status: "downloading" });
    const out = downloadedTracks([albumB, pl, albumA, partial]).map((t) => t.id);
    expect(out).toEqual(["y1", "x3", "x1", "x2"]);
  });
});

// ---- manager with the OPFS fake -------------------------------------------------------------

let root: FakeDir;
beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
  root = new FakeDir();
  setRootProvider(async () => root);
});

const fg = (fetchImpl: typeof fetch): FgDeps => ({
  fetch: fetchImpl,
  partSize: (_i, t) => trackPartSize(t),
  openPart: async (_i, t, a) => ({ writable: (await openTrackPart(t, a)).writable }),
  finalize: (_i, t) => finalizeTrackPart(t),
  removePart: (_i, t) => removeTrackPart(t),
  sleep: async () => {},
});

function make(
  opts: {
    bg?: BgApiLike | null;
    fetchImpl?: typeof fetch;
    est?: { usage: number; quota: number };
    conn?: { type?: string };
  } = {},
) {
  const removed: string[][] = [];
  const deps: MusicManagerDeps = {
    fg: fg(opts.fetchImpl ?? (async () => new Response(null, { status: 500 }))),
    bgApi: async () => opts.bg ?? null,
    storageEstimate: async () => opts.est ?? { usage: 0, quota: 1e12 },
    persist: async () => true,
    connection: () => opts.conn,
    trackSize: async (id) => (await trackFile(id))?.size ?? null,
    removeTracks: async (ids) => {
      removed.push(ids);
      for (const id of ids) await removeTrack(id);
    },
    removeAllTracks: async () => {},
    prefetchCovers: async () => {},
    now: () => 1000,
    origin: "https://x.test",
  };
  return { m: new MusicDownloadManager(deps), removed };
}

const settle = async (m: MusicDownloadManager, kind: "album" | "playlist", id: string) => {
  for (let i = 0; i < 100; i++) {
    const s = m.stateOf(kind, id);
    if (s === "complete" || s === "error" || s === "paused") return s;
    await new Promise((r) => setTimeout(r, 10));
  }
  return m.stateOf(kind, id);
};

const serve = (calls: string[]): typeof fetch =>
  (async (url: string) => {
    calls.push(String(url));
    const id = decodeURIComponent(String(url).split("/api/tracks/")[1]?.split("/")[0] ?? "");
    return bodyResponse(bytes(1000), { status: 200, headers: { etag: `"e-${id}"` } });
  }) as unknown as typeof fetch;

describe("MusicDownloadManager (foreground path)", () => {
  it("downloads an album via the track download route into tracks/ and completes", async () => {
    const calls: string[] = [];
    const { m } = make({ fetchImpl: serve(calls) });
    await m.load("u1");
    await m.start("album", album("a", [T("t1"), T("t2")]));
    expect(await settle(m, "album", "a")).toBe("complete");
    expect(calls.map((c) => c.replace("https://x.test", ""))).toEqual([
      "/api/tracks/t1/download",
      "/api/tracks/t2/download",
    ]);
    expect(root.read("tracks/t1")?.length).toBe(1000);
    expect(m.trackIndex().has("t2")).toBe(true);
    expect((await getMusicDownload("u1", "album", "a"))?.status).toBe("complete");
  });

  it("a playlist download does not fetch tracks already on disk from an album, and counts bytes once", async () => {
    const calls: string[] = [];
    const { m } = make({ fetchImpl: serve(calls) });
    await m.load("u1");
    await m.start("album", album("a", [T("t1"), T("t2")]));
    await settle(m, "album", "a");
    calls.length = 0;
    await m.start("playlist", playlist("p", [T("t2"), T("t3"), T("t4", { canDownload: false })]));
    expect(await settle(m, "playlist", "p")).toBe("complete");
    expect(calls.map((c) => c.replace("https://x.test", ""))).toEqual(["/api/tracks/t3/download"]);
    expect(m.get("playlist", "p")?.skipped).toBe(1);
    expect(m.totalBytes()).toBe(3000);
  });

  it("removing an album keeps files a playlist still lists, and removes the rest", async () => {
    const { m, removed } = make({ fetchImpl: serve([]) });
    await m.load("u1");
    await m.start("album", album("a", [T("t1"), T("t2")]));
    await settle(m, "album", "a");
    await m.start("playlist", playlist("p", [T("t2")]));
    await settle(m, "playlist", "p");
    await m.remove("album", "a");
    expect(removed.at(-1)).toEqual(["t1"]);
    expect(root.read("tracks/t1")).toBeNull();
    expect(root.read("tracks/t2")?.length).toBe(1000);
    expect(m.trackIndex().has("t2")).toBe(true);
    expect(await listMusicDownloads("u1")).toHaveLength(1);
  });

  it("refuses when the space check fails", async () => {
    const { m } = make({ est: { usage: 0, quota: 500 } });
    await m.load("u1");
    await expect(m.start("album", album("a", [T("t1")]))).rejects.toMatchObject({ kind: "quota" });
    expect(await listMusicDownloads("u1")).toHaveLength(0);
  });

  it("waits for Wi-Fi when only-Wi-Fi is on and the connection is cellular", async () => {
    const calls: string[] = [];
    const { m } = make({ fetchImpl: serve(calls), conn: { type: "cellular" } });
    await m.load("u1");
    await m.start("album", album("a", [T("t1")]));
    expect(m.get("album", "a")?.status).toBe("queued");
    expect(m.get("album", "a")?.note).toBe("Waiting for Wi-Fi");
    expect(calls).toHaveLength(0);
  });

  it("update fetches new tracks, drops unshared files of removed ones and refreshes the snapshot", async () => {
    const calls: string[] = [];
    const { m, removed } = make({ fetchImpl: serve(calls) });
    await m.load("u1");
    await m.start("playlist", playlist("p", [T("t1"), T("t2")], { updatedAt: 100 }));
    await settle(m, "playlist", "p");
    calls.length = 0;
    const fresh = playlist("p", [T("t2"), T("t3")], { updatedAt: 200 });
    expect(
      m.get("playlist", "p") && isStale(m.get("playlist", "p") as MusicDownloadRecord, fresh),
    ).toBe(true);
    await m.update("playlist", fresh);
    expect(await settle(m, "playlist", "p")).toBe("complete");
    expect(calls.map((c) => c.replace("https://x.test", ""))).toEqual(["/api/tracks/t3/download"]);
    expect(removed.at(-1)).toEqual(["t1"]);
    const snap = m.get("playlist", "p")?.snapshot as { updatedAt: number } | undefined;
    expect(snap?.updatedAt).toBe(200);
    expect(m.trackIndex().has("t1")).toBe(false);
  });

  it("downloads Liked Songs and a smart playlist like playlists and updates them by hand", async () => {
    const calls: string[] = [];
    const { m } = make({ fetchImpl: serve(calls) });
    await m.load("u1");
    await m.start(
      "playlist",
      playlist("liked", [T("t1")], { kind: "liked", name: "Liked Songs", updatedAt: 5 }),
    );
    await m.start(
      "playlist",
      playlist("smart1", [T("t1"), T("t2")], { kind: "smart", contentHash: "h1" }),
    );
    expect(await settle(m, "playlist", "liked")).toBe("complete");
    expect(await settle(m, "playlist", "smart1")).toBe("complete");
    expect(calls.filter((c) => c.includes("/t1/"))).toHaveLength(1); // the shared file once
    const liked = m.get("playlist", "liked")?.snapshot as { kind?: string } | undefined;
    expect(liked?.kind).toBe("liked");
    const fresh = playlist("smart1", [T("t2"), T("t3")], { kind: "smart", contentHash: "h2" });
    expect(isStale(m.get("playlist", "smart1") as MusicDownloadRecord, fresh)).toBe(true);
    await m.update("playlist", fresh);
    expect(await settle(m, "playlist", "smart1")).toBe("complete");
    const smart = m.get("playlist", "smart1")?.snapshot as { contentHash?: string } | undefined;
    expect(smart?.contentHash).toBe("h2");
  });

  it("a download that errors keeps finished files and can be resumed", async () => {
    let n = 0;
    const flaky: typeof fetch = (async (url: string) => {
      n++;
      if (String(url).includes("/t2/")) return new Response(null, { status: 500 });
      return bodyResponse(bytes(1000), { status: 200 });
    }) as unknown as typeof fetch;
    const { m } = make({ fetchImpl: flaky });
    await m.load("u1");
    await m.start("album", album("a", [T("t1"), T("t2")]));
    expect(await settle(m, "album", "a")).toBe("error");
    expect(m.get("album", "a")?.files[0]?.done).toBe(true);
    expect(n).toBeGreaterThan(1);
  });

  it("markGone flags a record that stays playable", async () => {
    const { m } = make({ fetchImpl: serve([]) });
    await m.load("u1");
    await m.start("album", album("a", [T("t1")]));
    await settle(m, "album", "a");
    await m.markGone("album", "a");
    expect(m.get("album", "a")?.gone).toBe(true);
    expect(m.isDownloaded("album", "a")).toBe(true);
  });
});

describe("MusicDownloadManager (Background Fetch path)", () => {
  it("registers batches of at most 4 requests with ?bg=1 and the dl:<user>:<kind>:<target>:<n> id", async () => {
    const calls: { id: string; urls: string[] }[] = [];
    const bg: BgApiLike = {
      fetch: vi.fn(async (id: string, reqs: Request[]) => {
        calls.push({ id, urls: reqs.map((r) => r.url) });
        return {
          id,
          downloaded: 0,
          downloadTotal: 0,
          abort: async () => true,
          addEventListener() {},
        };
      }),
      get: async () => undefined,
    };
    const { m } = make({ bg });
    await m.load("u1");
    const tracks = Array.from({ length: 6 }, (_, i) => T(`t${i + 1}`));
    await m.start("album", album("a", tracks));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.id).toBe("dl:u1:album:a:0");
    expect(calls[0]?.urls).toHaveLength(4);
    expect(calls[0]?.urls[0]).toBe("https://x.test/api/tracks/t1/download?bg=1");
    expect(m.get("album", "a")).toMatchObject({ status: "downloading", via: "bgfetch" });
  });
});

it("putMusicDownload round-trips through the store", async () => {
  const r = rec("album", "a", [T("t1")]);
  await putMusicDownload(r);
  expect(await getMusicDownload("u1", "album", "a")).toMatchObject({ targetId: "a" });
});
