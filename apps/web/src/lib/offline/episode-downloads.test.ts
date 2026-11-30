import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { ApiError } from "../api/client";
import { bytes, FakeDir, streamOf } from "../testing/opfs-fake";
import { episodeDetail } from "../testing/podcast-fixtures";
import {
  AUDIO_UNSUPPORTED,
  bgIdEpisode,
  type EpisodeDeps,
  EpisodeDownloadManager,
  episodeFetchPath,
  episodeIdFromUrl,
  PREPARE_FAILED,
  parseBgIdEpisode,
  snapshotStale,
} from "./episode-downloads";
import { getEpisodeDownload, resetDbForTests } from "./idb";
import {
  episodeFile,
  episodePartSize,
  finalizeEpisodePart,
  openEpisodePart,
  removeAllEpisodes,
  removeEpisode,
  removeEpisodePart,
  setRootProvider,
} from "./opfs";

let root: FakeDir;
let now = 1_000_000;
// biome-ignore lint/suspicious/noExplicitAny: the mock is replaced per test with differently typed fakes
let fetchMock: Mock<(...a: any[]) => Promise<Response>>;

function make(over: Partial<EpisodeDeps> = {}) {
  const deps: EpisodeDeps = {
    fetch: ((...a: unknown[]) => fetchMock(...a)) as typeof fetch,
    partSize: episodePartSize,
    openPart: async (id, append) => ({ writable: (await openEpisodePart(id, append)).writable }),
    finalize: finalizeEpisodePart,
    removePart: removeEpisodePart,
    removeFile: removeEpisode,
    removeAllFiles: removeAllEpisodes,
    prepareAudio: vi.fn(async () => ({ state: "ready" as const, size: 3000 })),
    audioState: vi.fn(async () => ({ state: "ready" as const, size: 3000 })),
    bgApi: async () => null,
    storageEstimate: async () => ({ usage: 0, quota: 1e9 }),
    persist: async () => true,
    connection: () => undefined,
    prefetchCovers: vi.fn(async () => {}),
    sleep: async () => {},
    now: () => now,
    ...over,
  };
  return { m: new EpisodeDownloadManager(deps), deps };
}

const data = bytes(3000, 7);
const ok = (body = data, extra: Record<string, string> = {}, status = 200) =>
  new Response(streamOf(body, 700) as unknown as BodyInit, {
    status,
    headers: { "Content-Length": String(body.length), ETag: '"v1"', ...extra },
  });
const start = { showTitle: "Field Notes", coverHash: "c1" };

beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
  root = new FakeDir();
  setRootProvider(async () => root);
  now = 1_000_000;
  fetchMock = vi.fn(async () => ok());
});

describe("episode download paths", () => {
  it("builds same-origin fetch paths and parses registration ids", () => {
    expect(episodeFetchPath("e1")).toBe("/api/episodes/e1/fetch?dl=1");
    expect(episodeFetchPath("e1", { bg: true })).toBe("/api/episodes/e1/fetch?bg=1");
    expect(episodeFetchPath("e1", { audio: true })).toBe("/api/episodes/e1/fetch?dl=1&audio=1");
    expect(episodeFetchPath("e1", { bg: true, audio: true })).toBe(
      "/api/episodes/e1/fetch?bg=1&audio=1",
    );
    expect(bgIdEpisode("u1", "e1")).toBe("dl:u1:ep:e1:0");
    expect(parseBgIdEpisode("dl:u1:ep:e1:0")).toEqual({ userId: "u1", episodeId: "e1", n: 0 });
    // book and music ids never parse as episodes
    expect(parseBgIdEpisode("dl:u1:b1:0")).toBeNull();
    expect(parseBgIdEpisode("dl:u1:album:a1:0")).toBeNull();
    expect(episodeIdFromUrl("https://x/api/episodes/e1/fetch?bg=1")).toBe("e1");
    expect(episodeIdFromUrl("/api/items/b1/files/f/download")).toBeNull();
  });

  it("snapshots older than a day are stale", () => {
    expect(snapshotStale({ addedAt: 0 } as never, 90_000_000)).toBe(true);
    expect(snapshotStale({ addedAt: 0 } as never, 1000)).toBe(false);
  });
});

describe("EpisodeDownloadManager", () => {
  it("downloads an audio episode in the foreground to episodes/<id> and records it", async () => {
    const { m, deps } = make();
    await m.load("u1");
    await m.start(episodeDetail({ id: "e1" }), start);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/episodes/e1/fetch?dl=1");
    expect(m.stateOf("e1")).toBe("complete");
    expect(m.isDownloaded("e1")).toBe(true);
    expect(root.read("episodes/e1")).toEqual(data);
    expect(root.list("episodes")).toEqual(["e1"]);
    const rec = await getEpisodeDownload("u1", "e1");
    expect(rec).toMatchObject({ status: "complete", audioOnly: true, auto: false });
    expect(rec?.snapshot.showTitle).toBe("Field Notes");
    expect(deps.prefetchCovers).toHaveBeenCalled();
    expect((await episodeFile("e1"))?.size).toBe(3000);
  });

  it("uses Background Fetch where supported, one request per episode", async () => {
    const reg = {
      id: "x",
      downloaded: 0,
      downloadTotal: 0,
      abort: async () => true,
      addEventListener() {},
    };
    const bg = { fetch: vi.fn(async () => reg), get: vi.fn(async () => undefined) };
    const { m } = make({ bgApi: async () => bg as never });
    await m.load("u1");
    await m.start(episodeDetail({ id: "e1" }), { ...start, auto: true });
    expect(fetchMock).not.toHaveBeenCalled();
    const [id, reqs, opts] = bg.fetch.mock.calls[0] as unknown as [
      string,
      Request[],
      { title: string; downloadTotal: number },
    ];
    expect(id).toBe("dl:u1:ep:e1:0");
    expect(reqs).toHaveLength(1);
    expect(reqs[0]?.url).toContain("/api/episodes/e1/fetch?bg=1");
    expect(opts.downloadTotal).toBe(3000);
    expect(await getEpisodeDownload("u1", "e1")).toMatchObject({
      status: "downloading",
      via: "bgfetch",
      bgId: "dl:u1:ep:e1:0",
      auto: true,
    });
  });

  it("a video episode downloads audio only: prepare, poll, then ?dl=1&audio=1", async () => {
    let polls = 0;
    const audioState = vi.fn(async () =>
      ++polls < 3 ? ({ state: "preparing" } as const) : ({ state: "ready", size: 3000 } as const),
    );
    const prepareAudio = vi.fn(async () => ({ state: "preparing" as const }));
    const states: string[] = [];
    const { m } = make({ prepareAudio, audioState });
    m.onChange(() => states.push(m.stateOf("v1")));
    await m.load("u1");
    await m.start(episodeDetail({ id: "v1", mediaKind: "video" }), start);
    expect(prepareAudio).toHaveBeenCalledWith("v1");
    expect(audioState).toHaveBeenCalledTimes(3);
    expect(states).toContain("preparing");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/episodes/v1/fetch?dl=1&audio=1");
    expect(m.stateOf("v1")).toBe("complete");
    expect(m.get("v1")?.audioOnly).toBe(true);
  });

  it("gives up preparing after 10 minutes: Couldn't prepare audio", async () => {
    const audioState = vi.fn(async () => {
      now += 5 * 60_000;
      return { state: "preparing" as const };
    });
    const { m } = make({ prepareAudio: async () => ({ state: "preparing" }), audioState });
    await m.load("u1");
    await m.start(episodeDetail({ id: "v1", mediaKind: "video" }), start);
    expect(m.stateOf("v1")).toBe("error");
    expect(m.get("v1")?.error).toBe(PREPARE_FAILED);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("unsupported_audio_codec: says so and offers no download", async () => {
    const prepareAudio = vi.fn(async () => {
      throw new ApiError({ kind: "http", status: 422, code: "audio_extract_failed" });
    });
    const { m } = make({ prepareAudio });
    await m.load("u1");
    await m.start(episodeDetail({ id: "v1", mediaKind: "video" }), start);
    expect(m.stateOf("v1")).toBe("error");
    expect(m.get("v1")?.error).toBe(AUDIO_UNSUPPORTED);
    expect(m.get("v1")?.note).toBe("unsupported_audio_codec");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a show with keep_video downloads the original and records audioOnly=false", async () => {
    const { m, deps } = make();
    await m.load("u1");
    await m.start(episodeDetail({ id: "v1", mediaKind: "video" }), { ...start, keepVideo: true });
    expect(deps.prepareAudio).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/episodes/v1/fetch?dl=1");
    expect(m.get("v1")?.audioOnly).toBe(false);
    expect(m.stateOf("v1")).toBe("complete");
  });

  it("a 200 answer to a ranged request restarts the file from 0", async () => {
    // 1000 bytes of an old attempt are on disk
    const { writable } = await openEpisodePart("e1", false);
    await writable.write(bytes(1000, 99) as BufferSource);
    await writable.close();
    fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      expect((init.headers as Record<string, string>).Range).toBe("bytes=1000-");
      return ok(); // upstream ignores Range: full body, 200
    });
    const { m } = make();
    await m.load("u1");
    await m.start(episodeDetail({ id: "e1", enclosureSize: 3000 }), start);
    expect(m.stateOf("e1")).toBe("complete");
    expect(root.read("episodes/e1")).toEqual(data);
  });

  it("resumes with 206 when the proxy honours the range", async () => {
    const { writable } = await openEpisodePart("e1", false);
    await writable.write(data.slice(0, 1000) as BufferSource);
    await writable.close();
    fetchMock = vi.fn(async () =>
      ok(data.slice(1000), { "Content-Range": "bytes 1000-2999/3000" }, 206),
    );
    const { m } = make();
    await m.load("u1");
    await m.start(episodeDetail({ id: "e1", enclosureSize: 3000 }), start);
    expect(root.read("episodes/e1")).toEqual(data);
  });

  it("a body that ends early WITHOUT Content-Length is an error, never complete", async () => {
    fetchMock = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(data.slice(0, 500));
              c.error(new Error("socket destroyed"));
            },
          }) as unknown as BodyInit,
          { status: 200 },
        ),
    );
    const { m } = make();
    await m.load("u1");
    await m.start(episodeDetail({ id: "e1", enclosureSize: null }), start);
    expect(m.stateOf("e1")).toBe("error");
    expect(m.isDownloaded("e1")).toBe(false);
    expect(root.read("episodes/e1")).toBeNull();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1); // retried before giving up
  });

  it("a short body with Content-Length is also an error", async () => {
    fetchMock = vi.fn(async () => {
      const r = ok(data.slice(0, 1000));
      return new Response(r.body, { status: 200, headers: { "Content-Length": "3000" } });
    });
    const { m } = make();
    await m.load("u1");
    await m.start(episodeDetail({ id: "e1", enclosureSize: 3000 }), start);
    expect(m.stateOf("e1")).toBe("error");
    expect(m.isDownloaded("e1")).toBe(false);
  });

  it("forbidden and gone map to clear errors", async () => {
    fetchMock = vi.fn(async () => new Response("", { status: 403 }));
    const { m } = make();
    await m.load("u1");
    await m.start(episodeDetail({ id: "e1" }), start);
    expect(m.get("e1")?.error).toBe("Downloads aren't allowed here");
  });

  it("waits for Wi-Fi when the connection is cellular", async () => {
    const { m } = make({ connection: () => ({ type: "cellular" }) });
    await m.load("u1");
    await m.start(episodeDetail({ id: "e1" }), start);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(m.get("e1")).toMatchObject({ status: "queued", note: "Waiting for Wi-Fi" });
  });

  it("refuses with a quota error when it will not fit", async () => {
    const { m } = make({ storageEstimate: async () => ({ usage: 999_999_000, quota: 1e9 }) });
    await m.load("u1");
    await expect(m.start(episodeDetail({ id: "e1", enclosureSize: 5000 }), start)).rejects.toThrow(
      "Not enough space",
    );
  });

  it("remove deletes the file and the record; removeAll clears everything", async () => {
    const { m } = make();
    await m.load("u1");
    await m.start(episodeDetail({ id: "e1" }), start);
    await m.start(episodeDetail({ id: "e2" }), start);
    await m.remove("e1");
    expect(root.list("episodes")).toEqual(["e2"]);
    expect(await getEpisodeDownload("u1", "e1")).toBeUndefined();
    await m.removeAll();
    expect(m.list()).toEqual([]);
  });

  it("finished clock: starts once, sweep per the setting, cleared when marked unplayed", async () => {
    const { m } = make();
    await m.load("u1");
    await m.start(episodeDetail({ id: "e1" }), start);
    await m.markFinished("e1");
    const first = m.get("e1")?.finishedAt;
    expect(first).toBe(now);
    now += 5000;
    await m.markFinished("e1");
    expect(m.get("e1")?.finishedAt).toBe(first);
    await m.clearFinished("e1");
    expect(m.get("e1")?.finishedAt).toBeUndefined();
    // setting "now": finishing removes the copy
    await m.setRemoveFinished("now");
    await m.markFinished("e1");
    expect(m.get("e1")).toBeUndefined();
    expect(root.read("episodes/e1")).toBeNull();
  });

  it("the setting alone never deletes; the next sweep does", async () => {
    const { m } = make();
    await m.load("u1");
    await m.start(episodeDetail({ id: "e1" }), start);
    await m.markFinished("e1");
    await m.setRemoveFinished("1d");
    expect(m.isDownloaded("e1")).toBe(true);
    await m.sweepFinished();
    expect(m.isDownloaded("e1")).toBe(true); // not a day yet
    now += 86_400_000;
    expect(await m.sweepFinished()).toEqual(["e1"]);
  });

  it("marks a copy gone without deleting it", async () => {
    const { m } = make();
    await m.load("u1");
    await m.start(episodeDetail({ id: "e1" }), start);
    await m.markGone("e1");
    expect(m.get("e1")?.gone).toBe(true);
    expect(m.isDownloaded("e1")).toBe(true);
  });
});
