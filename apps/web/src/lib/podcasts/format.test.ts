import { describe, expect, it } from "vitest";
import { episode } from "../testing/podcast-fixtures";
import {
  ADD_ERRORS,
  addErrorMessage,
  badgeLabel,
  badgeText,
  episodeMeta,
  episodeProgressPct,
  feedErrorReason,
  podcastStorageFor,
  READ_ONLY_TEXT,
  relativeDay,
  retentionLabel,
  retentionValid,
  showsFromDownloads,
  snapshotIsStale,
} from "./format";

const NOW = new Date(2026, 10, 9, 15, 0).getTime();
const daysAgo = (n: number) => NOW - n * 86_400_000;

describe("unplayed badge", () => {
  it("is hidden at 0 and capped at 99+", () => {
    expect(badgeText(0)).toBeNull();
    expect(badgeText(1)).toBe("1");
    expect(badgeText(99)).toBe("99");
    expect(badgeText(100)).toBe("99+");
    expect(badgeText(500)).toBe("99+");
  });
  it("has an accessible label", () => {
    expect(badgeLabel(3)).toBe("3 unplayed episodes");
    expect(badgeLabel(1)).toBe("1 unplayed episode");
  });
});

describe("dates and meta lines", () => {
  it("relative days", () => {
    expect(relativeDay(NOW, NOW)).toBe("Today");
    expect(relativeDay(daysAgo(1), NOW)).toBe("Yesterday");
    expect(relativeDay(daysAgo(3), NOW)).toBe("3 days ago");
    expect(relativeDay(daysAgo(8), NOW)).toBe("Last week");
    expect(relativeDay(daysAgo(15), NOW)).toBe("2 weeks ago");
  });
  it("new episode: Show · Today · 46 min", () => {
    const e = episode({ pubDate: NOW, durationMs: 46 * 60_000 });
    expect(episodeMeta(e, { withShow: true, now: NOW })).toBe("Field Notes · Today · 46 min");
    expect(episodeMeta(e, { now: NOW })).toBe("Today · 46 min");
  });
  it("in progress: 28 min left · 30%", () => {
    const e = episode({
      durationMs: 40 * 60_000,
      progress: {
        positionMs: 12 * 60_000,
        durationMs: 40 * 60_000,
        isFinished: false,
        updatedAt: 1,
      },
    });
    expect(episodeMeta(e, { now: NOW })).toBe("28 min left · 30%");
    expect(episodeProgressPct(e)).toBe(30);
  });
  it("played: Last week · 52 min · Played", () => {
    const e = episode({
      pubDate: daysAgo(8),
      durationMs: 52 * 60_000,
      progress: {
        positionMs: 52 * 60_000,
        durationMs: 52 * 60_000,
        isFinished: true,
        updatedAt: 1,
      },
    });
    expect(episodeMeta(e, { now: NOW })).toBe("Last week · 52 min · Played");
    expect(episodeProgressPct(e)).toBe(100);
  });
});

describe("Add podcast error messages", () => {
  it("maps every documented code", () => {
    const m = (code: string) => addErrorMessage({ code });
    expect(m("feed_url_invalid")).toBe("That doesn't look like a feed address.");
    expect(m("feed_url_blocked")).toBe(
      "That address isn't allowed. SoundBucket only fetches public feeds.",
    );
    expect(m("feed_unreachable")).toBe(
      "Couldn't reach that feed. Check the address and try again.",
    );
    expect(m("feed_too_large")).toBe("That feed is too large.");
    expect(m("not_a_feed")).toBe("That address isn't a podcast feed.");
    expect(m("no_playable_episodes")).toBe(
      "That feed has no audio or video episodes (YouTube and Spotify-only shows aren't supported).",
    );
    expect(m("already_subscribed")).toBe("Already added");
    expect(m("bucket_read_only")).toBe(
      "This server's bucket is read-only, so episodes can't be kept on it. Streaming works.",
    );
    expect(m("rate_limited")).toBe("Too many tries. Wait a moment.");
    expect(READ_ONLY_TEXT).toBe(ADD_ERRORS.bucket_read_only);
  });
  it("a network failure says offline; unknown codes fall back generically", () => {
    expect(addErrorMessage({ isNetwork: true })).toBe("You're offline");
    expect(addErrorMessage({ code: "weird" })).toBe("Couldn't add that podcast. Try again.");
  });
});

describe("retention and feed errors", () => {
  it("validates the number field ranges", () => {
    expect(retentionValid("all", 0)).toBe(true);
    expect(retentionValid("last_n", 1)).toBe(true);
    expect(retentionValid("last_n", 1000)).toBe(true);
    expect(retentionValid("last_n", 1001)).toBe(false);
    expect(retentionValid("last_n", 0)).toBe(false);
    expect(retentionValid("days", 3650)).toBe(true);
    expect(retentionValid("days", 3651)).toBe(false);
    expect(retentionValid("days", 1.5)).toBe(false);
    expect(retentionLabel("last_n", 10)).toBe("Last 10 episodes");
  });
  it("shortens a feed error to a reason", () => {
    expect(feedErrorReason("feed_unreachable: timeout")).toBe("the feed couldn't be reached");
    expect(feedErrorReason(null)).toBe("unknown error");
  });
});

describe("snapshots", () => {
  it("staleness after a day", () => {
    expect(snapshotIsStale({ addedAt: 0 }, 86_400_001)).toBe(true);
    expect(snapshotIsStale({ addedAt: 0 }, 86_000_000)).toBe(false);
  });
  it("groups completed downloads by show for the offline tab", () => {
    const r = (id: string, podcastId: string, title: string, status = "complete") =>
      ({
        episodeId: id,
        status,
        snapshot: { episode: { podcastId }, showTitle: title, coverHash: null },
      }) as never;
    expect(
      showsFromDownloads([
        r("a", "p2", "Zed"),
        r("b", "p1", "Alpha"),
        r("c", "p1", "Alpha"),
        r("d", "p3", "X", "queued"),
      ]),
    ).toEqual([
      { id: "p1", title: "Alpha", coverHash: null, count: 2 },
      { id: "p2", title: "Zed", coverHash: null, count: 1 },
    ]);
  });
});

describe("podcast storage copy by library", () => {
  const caps = { preserve: false, preserveReason: "no_allowance" as const };
  it("a Drive library ignores the server allowance and says Google Drive", () => {
    const r = podcastStorageFor({ storageType: "gdrive", uploads: { available: true } }, caps);
    expect(r).toEqual({ where: "drive", allowed: true, blocked: null });
  });
  it("a Drive library that can't be written to is blocked with a Drive reason", () => {
    const r = podcastStorageFor({ storageType: "gdrive", uploads: { available: false } }, caps);
    expect(r.allowed).toBe(false);
    expect(r.blocked).toMatch(/Google Drive/);
  });
  it("a server library keeps the server facts", () => {
    const r = podcastStorageFor({ storageType: "s3" }, caps);
    expect(r).toEqual({ where: "server", allowed: false, blocked: "No storage allowance" });
    expect(podcastStorageFor(undefined, { preserve: true }).allowed).toBe(true);
  });
  it("maps the Drive podcast error codes", () => {
    expect(addErrorMessage({ code: "storage_full" })).toMatch(/Google Drive is full/);
    expect(addErrorMessage({ code: "drive_read_only" })).toMatch(/turned off/);
  });
});
