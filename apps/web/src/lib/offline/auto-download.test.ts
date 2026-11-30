import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { episode } from "../testing/podcast-fixtures";
import {
  AUTO_CAP,
  type AutoPlanInput,
  dismissEpisode,
  getAutoSetting,
  getDismissed,
  listAutoShows,
  planAutoDownload,
  runAutoDownload,
  setAutoSetting,
} from "./auto-download";
import { finishedToRemove, REMOVE_FINISHED_OPTIONS } from "./episode-downloads";
import { type EpisodeDownloadRecord, resetDbForTests } from "./idb";

const eps = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    episode({ id: `e${i + 1}`, title: `Ep ${i + 1}`, pubDate: 1_000_000 - i * 1000 }),
  );

const rec = (id: string, over: Partial<EpisodeDownloadRecord> = {}): EpisodeDownloadRecord => ({
  userId: "u1",
  episodeId: id,
  status: "complete",
  via: "foreground",
  file: { size: 10, bytesDone: 10, done: true },
  snapshot: { episode: episode({ id }) as never, showTitle: "Show", coverHash: null },
  bytesTotal: 10,
  audioOnly: true,
  auto: true,
  addedAt: 1,
  ...over,
});

const base = (over: Partial<AutoPlanInput> = {}): AutoPlanInput => ({
  setting: "3",
  episodes: eps(6),
  records: [],
  dismissed: [],
  autoTotal: 0,
  online: true,
  networkOk: true,
  spaceOk: true,
  ...over,
});

describe("auto-download planner", () => {
  it("off does nothing", () => {
    expect(planAutoDownload(base({ setting: "off" }))).toEqual({
      fetch: [],
      drop: [],
      reason: "off",
    });
  });

  it("fetches the newest N unplayed episodes", () => {
    expect(planAutoDownload(base({ setting: "1" })).fetch.map((e) => e.id)).toEqual(["e1"]);
    expect(planAutoDownload(base({ setting: "3" })).fetch.map((e) => e.id)).toEqual([
      "e1",
      "e2",
      "e3",
    ]);
  });

  it("skips played episodes and those already downloaded", () => {
    const episodes = eps(6);
    episodes[0] = episode({
      ...episodes[0],
      progress: { positionMs: 1, durationMs: 1, isFinished: true, updatedAt: 1 },
    });
    const plan = planAutoDownload(
      base({ setting: "3", episodes, records: [rec("e2", { auto: false })] }),
    );
    expect(plan.fetch.map((e) => e.id)).toEqual(["e3"]);
  });

  it("never fetches an episode the user removed by hand", () => {
    const plan = planAutoDownload(base({ setting: "3", dismissed: ["e1", "e3"] }));
    expect(plan.fetch.map((e) => e.id)).toEqual(["e2"]);
  });

  it("keeps at most 20 auto-downloaded episodes per device", () => {
    expect(AUTO_CAP).toBe(20);
    expect(planAutoDownload(base({ setting: "3", autoTotal: 19 })).fetch).toHaveLength(1);
    expect(planAutoDownload(base({ setting: "3", autoTotal: 20 })).fetch).toHaveLength(0);
  });

  it("respects Wi-Fi gating, the space check and never runs offline", () => {
    expect(planAutoDownload(base({ networkOk: false }))).toMatchObject({
      fetch: [],
      reason: "network",
    });
    expect(planAutoDownload(base({ spaceOk: false }))).toMatchObject({
      fetch: [],
      reason: "space",
    });
    expect(planAutoDownload(base({ online: false }))).toMatchObject({
      fetch: [],
      reason: "offline",
    });
  });

  it("drops superseded auto copies but never one in progress or a manual download", () => {
    const episodes = eps(6);
    episodes[4] = episode({
      ...episodes[4],
      progress: { positionMs: 500, durationMs: 1000, isFinished: false, updatedAt: 1 },
    });
    const records = [rec("e4"), rec("e5"), rec("e6", { auto: false }), rec("e1")];
    const plan = planAutoDownload(base({ setting: "1", episodes, records, autoTotal: 3 }));
    expect(plan.drop).toEqual(["e4"]);
    expect(plan.fetch).toEqual([]);
  });
});

describe("auto settings and the runner", () => {
  beforeEach(async () => {
    await resetDbForTests();
    indexedDB.deleteDatabase("soundbucket");
  });
  afterEach(() => vi.restoreAllMocks());

  it("stores the setting per user and show, default off", async () => {
    expect(await getAutoSetting("u1", "p1")).toBe("off");
    await setAutoSetting("u1", "p1", "3");
    await setAutoSetting("u2", "p1", "1");
    expect(await getAutoSetting("u1", "p1")).toBe("3");
    expect(await getAutoSetting("u2", "p1")).toBe("1");
    expect(await listAutoShows("u1")).toEqual([{ podcastId: "p1", setting: "3" }]);
  });

  it("remembers episodes removed by hand", async () => {
    await dismissEpisode("u1", "p1", "e1");
    await dismissEpisode("u1", "p1", "e1");
    expect(await getDismissed("u1", "p1")).toEqual(["e1"]);
  });

  const deps = (over: Record<string, unknown> = {}) => {
    const start = vi.fn(async (_ep: unknown, _opts: unknown) => {});
    const remove = vi.fn(async () => {});
    return {
      start,
      remove,
      d: {
        userId: "u1",
        online: () => true,
        networkOk: () => true,
        spaceOk: async () => true,
        episodesOf: async () => eps(5),
        episode: async (id: string) =>
          ({
            ...episode({ id }),
            description: null,
            enclosureSize: 1,
            preserveState: "none",
            canPin: false,
          }) as never,
        showInfo: async () => ({ title: "Show", coverHash: null, keepVideo: false }),
        records: () => [],
        start,
        remove,
        ...over,
      },
    };
  };

  it("starts the planned episodes as auto downloads", async () => {
    await setAutoSetting("u1", "p1", "3");
    const { d, start } = deps();
    expect(await runAutoDownload(d)).toEqual(["e1", "e2", "e3"]);
    expect(start).toHaveBeenCalledTimes(3);
    expect(start.mock.calls[0]?.[1]).toMatchObject({ auto: true, showTitle: "Show" });
  });

  it("does nothing offline, and a failing show does not stop the others", async () => {
    await setAutoSetting("u1", "p1", "1");
    await setAutoSetting("u1", "p2", "1");
    expect(await runAutoDownload(deps({ online: () => false }).d)).toEqual([]);
    let n = 0;
    const { d } = deps({
      episodesOf: async () => {
        if (n++ === 0) throw new Error("boom");
        return eps(2);
      },
    });
    expect(await runAutoDownload(d)).toEqual(["e1"]);
  });
});

describe("remove finished episodes (the four settings)", () => {
  const day = 86_400_000;
  const now = 100 * day;
  const recs = [
    rec("a", { finishedAt: now - 10 }),
    rec("b", { finishedAt: now - 2 * day }),
    rec("c", { finishedAt: now - 8 * day }),
    rec("d"), // not finished
    rec("e", { finishedAt: now - 9 * day, status: "downloading" }),
  ];
  it("offers Never, right after, 1 day and 7 days", () => {
    expect(REMOVE_FINISHED_OPTIONS.map((o) => o.value)).toEqual(["never", "now", "1d", "7d"]);
  });
  it("never removes nothing", () => {
    expect(finishedToRemove(recs, "never", now)).toEqual([]);
  });
  it("right after finishing removes every finished, completed copy", () => {
    expect(finishedToRemove(recs, "now", now)).toEqual(["a", "b", "c"]);
  });
  it("1 day and 7 days use the finished clock", () => {
    expect(finishedToRemove(recs, "1d", now)).toEqual(["b", "c"]);
    expect(finishedToRemove(recs, "7d", now)).toEqual(["c"]);
  });
});
