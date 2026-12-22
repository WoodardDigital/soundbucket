import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  trackStreams: vi.fn(),
  episodeStream: vi.fn(),
  stream: vi.fn(),
}));
vi.mock("../api/client", async (orig) => ({
  ...(await orig<typeof import("../api/client")>()),
  api: h,
}));

import { type PreviewSource, resolveSource, SharePreview } from "./preview.svelte";

/** Just enough of an audio element: events by hand, no media. */
class FakeAudio extends EventTarget {
  src = "";
  currentTime = 0;
  preload = "";
  paused = true;
  play = vi.fn(async () => {
    this.paused = false;
    this.dispatchEvent(new Event("playing"));
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
  load = vi.fn();
  removeAttribute = vi.fn((name: string) => {
    if (name === "src") this.src = "";
  });
  loaded() {
    this.dispatchEvent(new Event("loadedmetadata"));
  }
  at(sec: number) {
    this.currentTime = sec;
    this.dispatchEvent(new Event("timeupdate"));
  }
}

let audios: FakeAudio[] = [];
let pauseMain: ReturnType<typeof vi.fn>;
let order: string[];
let preview: SharePreview;

const one = (url = "https://cdn/a.m4a", durationMs = 200_000): PreviewSource => ({
  durationMs,
  files: [{ offsetMs: 0, durationMs, url }],
  fallbackUrl: null,
});
const two: PreviewSource = {
  durationMs: 200_000,
  files: [
    { offsetMs: 0, durationMs: 100_000, url: "https://cdn/1.m4a" },
    { offsetMs: 100_000, durationMs: 100_000, url: "https://cdn/2.m4a" },
  ],
  fallbackUrl: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  audios = [];
  order = [];
  pauseMain = vi.fn(() => order.push("pause-main"));
  preview = new SharePreview({
    pauseMain: pauseMain as unknown as () => void,
    makeAudio: () => {
      const a = new FakeAudio();
      order.push("make-audio");
      audios.push(a);
      return a as unknown as HTMLAudioElement;
    },
  });
});

describe("SharePreview", () => {
  it("pauses the main player first, on its own element", () => {
    preview.play(one(), 30_000, 60_000);
    expect(pauseMain).toHaveBeenCalledOnce();
    expect(order).toEqual(["pause-main", "make-audio"]);
    expect(audios).toHaveLength(1);
    expect(audios[0]?.src).toBe("https://cdn/a.m4a");
    expect(preview.status).toBe("loading");
  });

  it("seeks to the start once the stream is ready and plays", async () => {
    preview.play(one(), 30_000, 60_000);
    const a = audios[0] as FakeAudio;
    a.loaded();
    expect(a.currentTime).toBe(30);
    expect(a.play).toHaveBeenCalled();
    await Promise.resolve();
    expect(preview.status).toBe("playing");
  });

  it("stops at the end of the selection, once", async () => {
    preview.play(one(), 30_000, 60_000);
    const a = audios[0] as FakeAudio;
    a.loaded();
    await Promise.resolve();
    a.at(45);
    expect(preview.status).toBe("playing");
    expect(preview.positionMs).toBe(45_000);
    a.at(59.97);
    expect(preview.status).toBe("idle");
    expect(a.pause).toHaveBeenCalled();
    expect(a.src).toBe("");
  });

  it("an audiobook preview uses the file that holds the start and stops at the end of that file", async () => {
    preview.play(two, 90_000, 130_000);
    // start is in file 1; the clip ends where that file ends (100 s), like the server's clip
    expect(audios[0]?.src).toBe("https://cdn/1.m4a");
    const a = audios[0] as FakeAudio;
    a.loaded();
    expect(a.currentTime).toBe(90);
    await Promise.resolve();
    a.at(99.99);
    expect(preview.status).toBe("idle");
  });

  it("a start inside the second file seeks inside that file", () => {
    preview.play(two, 150_000, 200_000);
    expect(audios[0]?.src).toBe("https://cdn/2.m4a");
    (audios[0] as FakeAudio).loaded();
    expect((audios[0] as FakeAudio).currentTime).toBe(50);
  });

  it("stop() ends it at once and lets go of the stream", () => {
    preview.play(one(), 0, 30_000);
    const a = audios[0] as FakeAudio;
    preview.stop();
    expect(preview.status).toBe("idle");
    expect(a.pause).toHaveBeenCalled();
    expect(a.load).toHaveBeenCalled();
    // late events of the old element do nothing
    a.loaded();
    expect(a.play).not.toHaveBeenCalled();
  });

  it("a second play replaces the first", () => {
    preview.play(one("https://cdn/a.m4a"), 0, 30_000);
    preview.play(one("https://cdn/b.m4a"), 10_000, 40_000);
    expect(audios).toHaveLength(2);
    expect((audios[0] as FakeAudio).pause).toHaveBeenCalled();
    expect(audios[1]?.src).toBe("https://cdn/b.m4a");
    expect(pauseMain).toHaveBeenCalledTimes(2);
  });

  it("says so when the stream fails", () => {
    preview.play(one(), 0, 30_000);
    (audios[0] as FakeAudio).dispatchEvent(new Event("error"));
    expect(preview.status).toBe("idle");
    expect(preview.error).toMatch(/Couldn't play the preview/);
  });

  it("an episode tries its proxy URL once before giving up", () => {
    preview.play({ ...one("https://cdn/a.m4a"), fallbackUrl: "/api/media/episodes/e1" }, 0, 30_000);
    const a = audios[0] as FakeAudio;
    a.dispatchEvent(new Event("error"));
    expect(a.src).toBe("/api/media/episodes/e1");
    expect(preview.status).toBe("loading");
    a.dispatchEvent(new Event("error"));
    expect(preview.error).not.toBeNull();
  });

  it("a play() the browser refuses is an error, not a hang", async () => {
    preview.play(one(), 0, 30_000);
    const a = audios[0] as FakeAudio;
    a.play.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    a.loaded();
    await Promise.resolve();
    await Promise.resolve();
    expect(preview.status).toBe("idle");
    expect(preview.error).not.toBeNull();
  });
});

describe("resolveSource", () => {
  it("a track: the batch stream endpoint, one id", async () => {
    h.trackStreams.mockResolvedValue({
      expiresAt: 1,
      tracks: [{ trackId: "t1", url: "https://cdn/t1", mime: "audio/mpeg", durationMs: 180_000 }],
      unavailable: [],
    });
    const s = await resolveSource({
      kind: "track",
      id: "t1",
      title: "x",
      subtitle: null,
      durationMs: 180_000,
      coverId: "a",
      coverHash: null,
    });
    expect(h.trackStreams).toHaveBeenCalledWith(["t1"]);
    expect(s.files).toEqual([{ offsetMs: 0, durationMs: 180_000, url: "https://cdn/t1" }]);
  });

  it("a track the server will not stream is an error", async () => {
    h.trackStreams.mockResolvedValue({ expiresAt: 1, tracks: [], unavailable: ["t1"] });
    await expect(
      resolveSource({
        kind: "track",
        id: "t1",
        title: "x",
        subtitle: null,
        durationMs: 1,
        coverId: "a",
        coverHash: null,
      }),
    ).rejects.toThrow();
  });

  it("an episode: the episode stream, with its proxy as the fallback", async () => {
    h.episodeStream.mockResolvedValue({
      expiresAt: 1,
      source: "presigned",
      url: "https://cdn/e1",
      mime: "audio/mpeg",
      durationMs: null,
      mediaKind: "audio",
      fallbackUrl: "/api/media/episodes/e1",
      watch: null,
    });
    const s = await resolveSource({
      kind: "episode",
      id: "e1",
      title: "x",
      subtitle: null,
      durationMs: null,
      coverId: "p",
      coverHash: null,
    });
    expect(s.files[0]?.url).toBe("https://cdn/e1");
    expect(s.fallbackUrl).toBe("/api/media/episodes/e1");
    expect(s.durationMs).toBeNull();
  });

  it("books and sermons: every file with its item-level offset", async () => {
    h.stream.mockResolvedValue({
      expiresAt: 1,
      files: [
        {
          fileId: "f2",
          idx: 1,
          url: "https://cdn/2",
          offsetMs: 100_000,
          durationMs: 50_000,
          mime: "audio/mpeg",
        },
        {
          fileId: "f1",
          idx: 0,
          url: "https://cdn/1",
          offsetMs: 0,
          durationMs: 100_000,
          mime: "audio/mpeg",
        },
      ],
    });
    for (const kind of ["book", "sermon"] as const) {
      const s = await resolveSource({
        kind,
        id: "b1",
        title: "x",
        subtitle: null,
        durationMs: null,
        coverId: "b1",
        coverHash: null,
      });
      expect(s.files.map((f) => f.url)).toEqual(["https://cdn/1", "https://cdn/2"]);
      expect(s.durationMs).toBe(150_000);
    }
    expect(h.stream).toHaveBeenCalledWith("b1");
  });
});
