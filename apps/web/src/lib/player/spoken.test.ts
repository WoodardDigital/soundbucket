import { describe, expect, it } from "vitest";
import { detail } from "../testing/fixtures";
import { episodeDetail } from "../testing/podcast-fixtures";
import {
  bookTarget,
  canFallBackToProxy,
  episodeTarget,
  freshestResume,
  pickEpisodeSource,
  showSpeedKey,
} from "./spoken";

describe("SpokenTarget adapters", () => {
  it("adapts a book: files and chapters kept, speed key is the book id", () => {
    const b = detail({ id: "b9", fileSizes: [10, 10] });
    const t = bookTarget(b);
    expect(t).toMatchObject({
      targetType: "book",
      id: "b9",
      speedKey: "b9",
      subtitle: "Jane Austen",
    });
    expect(t.files).toHaveLength(2);
    expect(t.book).toBe(b);
  });

  it("adapts an episode: one file, no chapters, per-show speed key", () => {
    const e = episodeDetail({ id: "e7", podcastId: "p3", durationMs: 90_000, enclosureSize: 555 });
    const t = episodeTarget(e);
    expect(t).toMatchObject({
      targetType: "episode",
      id: "e7",
      title: e.title,
      subtitle: "Field Notes",
      durationMs: 90_000,
      speedKey: "show:p3",
      showId: "p3",
    });
    expect(t.files).toHaveLength(1);
    expect(t.files[0]).toMatchObject({ id: "e7", offsetMs: 0, durationMs: 90_000, size: 555 });
    expect(t.chapters).toEqual([]);
    expect(t.coverUrl).toBeNull();
  });

  it("uses the progress duration when the feed gave none, and the show cover", () => {
    const e = episodeDetail({
      durationMs: null,
      progress: { positionMs: 5, durationMs: 77_000, isFinished: false, updatedAt: 1 },
    });
    expect(episodeTarget(e, "hash1").durationMs).toBe(77_000);
    expect(episodeTarget(e, "hash1").coverUrl).toContain("/api/items/p1/cover");
  });

  it("show speed keys cannot collide with a book id (a uuid)", () => {
    expect(showSpeedKey("p1")).toBe("show:p1");
    expect(showSpeedKey("p1")).not.toBe("p1");
  });
});

describe("freshestResume", () => {
  const c = (positionMs: number, at: number, isFinished = false) => ({
    positionMs,
    at,
    isFinished,
  });
  it("takes the freshest of server, local store and queued write", () => {
    expect(freshestResume(c(100, 1), c(200, 2), c(300, 3))).toBe(300);
    expect(freshestResume(c(100, 5), c(200, 2), null)).toBe(100);
    expect(freshestResume(null, c(200, 2), c(50, 1))).toBe(200);
  });
  it("restarts a finished target from 0 and starts from 0 with nothing known", () => {
    expect(freshestResume(c(9000, 1, true), null, null)).toBe(0);
    expect(freshestResume(c(100, 1), c(9000, 2, true), null)).toBe(0);
    expect(freshestResume(null, null, null)).toBe(0);
  });
});

describe("episode source choice", () => {
  const stream = {
    source: "direct" as const,
    url: "https://pub/x.mp3",
    fallbackUrl: "/api/episodes/e1/fetch",
  };
  it("prefers the downloaded copy, then the stream url", () => {
    expect(pickEpisodeSource(true, stream, false)).toEqual({ kind: "opfs" });
    expect(pickEpisodeSource(false, stream, false)).toEqual({
      kind: "url",
      url: "https://pub/x.mp3",
      via: "direct",
    });
    expect(pickEpisodeSource(false, null, false)).toBeNull();
  });
  it("uses the proxy once the episode fell back this session", () => {
    expect(pickEpisodeSource(false, stream, true)).toEqual({
      kind: "url",
      url: "/api/episodes/e1/fetch",
      via: "proxy",
    });
  });
  it("falls back to the proxy at most once and never from the proxy", () => {
    expect(canFallBackToProxy("direct", false)).toBe(true);
    expect(canFallBackToProxy("presigned", false)).toBe(true);
    expect(canFallBackToProxy("direct", true)).toBe(false);
    expect(canFallBackToProxy("proxy", false)).toBe(false);
    expect(canFallBackToProxy(null, false)).toBe(false);
  });
});
