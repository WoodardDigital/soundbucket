import { beforeEach, describe, expect, it } from "vitest";
import { progressStore } from "./progress.svelte";
import {
  applySermonProgress,
  formatPreached,
  isSermonLibrary,
  itemAsSermon,
  seriesLine,
  sermonAsItem,
  sermonByline,
  sermonPct,
  sermonPlayed,
} from "./sermons";
import { sermon, sermonDetail } from "./testing/sermon-fixtures";

beforeEach(() => progressStore.clear());

describe("formatPreached", () => {
  it("reads a day, a month and a year", () => {
    expect(formatPreached("1985-03-10")).toBe("Mar 10, 1985");
    expect(formatPreached("1985-03")).toBe("Mar 1985");
    expect(formatPreached("1985")).toBe("1985");
  });
  it("gives null for nothing or nonsense", () => {
    expect(formatPreached(null)).toBeNull();
    expect(formatPreached(undefined)).toBeNull();
    expect(formatPreached("March")).toBeNull();
    expect(formatPreached("1985-13")).toBe("1985");
  });
});

describe("bylines", () => {
  it("joins preacher and series, skipping what is missing", () => {
    expect(sermonByline(sermon({ series: { id: "r", name: "Romans", position: 2 } }))).toBe(
      "Pastor Example · Romans",
    );
    expect(sermonByline(sermon())).toBe("Pastor Example");
    expect(sermonByline(sermon({ preacher: null }))).toBe("");
  });
  it("shows a series with its position when known", () => {
    expect(seriesLine(sermon({ series: { id: "r", name: "Romans", position: 3 } }))).toBe(
      "Romans · Part 3",
    );
    expect(seriesLine(sermon({ series: { id: "r", name: "Romans", position: null } }))).toBe(
      "Romans",
    );
    expect(seriesLine(sermon())).toBe("");
  });
});

describe("progress", () => {
  it("feeds the shared store and reads percent and played from it", () => {
    const s = sermon({
      progress: { positionMs: 600_000, durationMs: 2_400_000, played: false, updatedAt: 5 },
    });
    expect(sermonPct(s)).toBe(25);
    applySermonProgress([s]);
    expect(progressStore.get("s1")?.positionMs).toBe(600_000);
    expect(sermonPlayed(s)).toBe(false);
    progressStore.apply("s1", {
      positionMs: 2_400_000,
      durationMs: 2_400_000,
      isFinished: true,
      clientUpdatedAt: 9,
    });
    expect(sermonPlayed(s)).toBe(true);
    expect(sermonPct(s)).toBe(100);
  });
  it("is zero and unplayed without progress", () => {
    expect(sermonPct(sermon())).toBe(0);
    expect(sermonPlayed(sermon())).toBe(false);
  });
});

describe("player adapters", () => {
  it("shows a sermon to the player as a book with the preacher as author", () => {
    const d = sermonDetail({
      series: { id: "r", name: "Romans", position: 2 },
      progress: { positionMs: 5, durationMs: 10, played: true, updatedAt: 3 },
    });
    const item = sermonAsItem(d);
    expect(item).toMatchObject({
      id: "s1",
      kind: "book",
      title: "Faith Alone",
      authors: [{ name: "Pastor Example" }],
      durationMs: 2_400_000,
      publishYear: 1985,
      series: [{ name: "Romans", sequence: "2" }],
      progress: { isFinished: true, positionMs: 5 },
      chapters: [],
      canDownload: true,
    });
    expect(item.files).toHaveLength(1);
  });

  it("round-trips a downloaded snapshot back to a sermon with its full date", () => {
    const back = itemAsSermon(sermonAsItem(sermonDetail()));
    expect(back).toMatchObject({
      id: "s1",
      title: "Faith Alone",
      preacher: { name: "Pastor Example" },
      preachedOn: "1985-03-10",
      series: null,
      durationMs: 2_400_000,
    });
  });
});

describe("isSermonLibrary", () => {
  it("reads the account's library list, so it works for an offline copy", async () => {
    const { session } = await import("./auth/session.svelte");
    session.me = {
      libraries: [
        { id: "l1", name: "Books", kind: "book", role: "listener", canDownload: true },
        { id: "l2", name: "Messages", kind: "sermon", bookLayout: "folders", role: "listener" },
      ],
    } as never;
    expect(isSermonLibrary("l2")).toBe(true);
    expect(isSermonLibrary("l1")).toBe(false);
    expect(isSermonLibrary("nope")).toBe(false);
  });
});
