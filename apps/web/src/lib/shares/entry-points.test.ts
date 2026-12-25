import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import EpisodeSheet from "$lib/podcasts/EpisodeSheet.svelte";
import { episode, episodeDetail } from "$lib/testing/podcast-fixtures";
import { playlistShareMenuItems, SHARE_OFFLINE_HINT, shareMenuItems } from "./menu";
import { sharesStore } from "./store.svelte";
import {
  episodeShareTarget,
  itemShareTarget,
  playlistShareTarget,
  sermonShareTarget,
  spokenShareTarget,
  trackShareTarget,
} from "./targets";

const LIMITS = {
  enabled: true,
  minMs: 5000,
  maxMusicMs: 60_000,
  maxSpokenMs: 300_000,
  ttlDays: 30,
  maxActive: 100,
  maxPlaylistTracks: 200,
};
const track = {
  id: "t1",
  albumId: "al1",
  albumTitle: "Nocturnes",
  libraryId: "m1",
  disc: 1,
  number: 1,
  title: "Op. 9",
  artists: [{ id: "a", name: "Chopin" }],
  albumArtist: { id: "a", name: "Chopin" },
  durationMs: 200_000,
  size: 1,
  mime: "audio/mpeg",
  coverHash: "h1",
  canDownload: true,
};

beforeEach(() => {
  vi.restoreAllMocks();
  sharesStore.reset();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = { libraries: [{ id: "ls", kind: "sermon" }] } as never;
});
afterEach(cleanup);

describe("the Share menu entry", () => {
  it("is absent until the server says sharing is on, and when it is off", () => {
    expect(shareMenuItems(trackShareTarget(track))).toEqual([]);
    sharesStore.limits = { ...LIMITS, enabled: false };
    expect(shareMenuItems(trackShareTarget(track))).toEqual([]);
  });

  it("is one 'Share a clip' item that opens the sheet for that target", () => {
    sharesStore.limits = { ...LIMITS };
    const items = shareMenuItems(trackShareTarget(track));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ label: "Share a clip", icon: "share", disabled: false });
    items[0]?.onselect();
    expect(sharesStore.target).toMatchObject({ kind: "track", id: "t1", title: "Op. 9" });
  });

  it("is disabled offline and says why", () => {
    sharesStore.limits = { ...LIMITS };
    session.onlineFlag = false;
    const item = shareMenuItems(trackShareTarget(track))[0];
    expect(item?.disabled).toBe(true);
    expect(item?.hint).toBe(SHARE_OFFLINE_HINT);
  });
});

describe("what each place hands to the sheet", () => {
  it("a song: its album's cover, its artists", () => {
    expect(trackShareTarget(track)).toEqual({
      kind: "track",
      id: "t1",
      title: "Op. 9",
      subtitle: "Chopin",
      durationMs: 200_000,
      coverId: "al1",
      coverHash: "h1",
    });
  });

  it("an episode: the show's name and cover", () => {
    const t = episodeShareTarget(
      episode({ id: "e9", podcastId: "p9", podcastTitle: "Field Notes" }),
      "sh",
    );
    expect(t).toMatchObject({
      kind: "episode",
      id: "e9",
      subtitle: "Field Notes",
      coverId: "p9",
      coverHash: "sh",
    });
  });

  it("an item is a sermon when it lives in a sermons library, else an audiobook", () => {
    const base = {
      id: "i1",
      title: "T",
      authors: [{ id: "x", name: "Writer" }],
      durationMs: 1000,
      coverHash: null,
    };
    expect(itemShareTarget({ ...base, libraryId: "ls" }).kind).toBe("sermon");
    expect(itemShareTarget({ ...base, libraryId: "lb" })).toMatchObject({
      kind: "book",
      subtitle: "Writer",
      coverId: "i1",
    });
  });

  it("a sermon row: preacher and series", () => {
    expect(
      sermonShareTarget({
        id: "s1",
        title: "On hope",
        preacher: { id: "p", name: "Rev. Ames" },
        series: { id: "r", name: "Advent", position: 2 },
        durationMs: 1_800_000,
        coverHash: null,
      }),
    ).toMatchObject({ kind: "sermon", subtitle: "Rev. Ames · Advent", durationMs: 1_800_000 });
  });

  it("the player's loaded item, for the full-screen player", () => {
    const ep = spokenShareTarget({
      targetType: "episode",
      id: "e1",
      title: "T",
      subtitle: "Show",
      durationMs: 0,
      coverUrl: null,
      files: [],
      chapters: [],
      speedKey: "k",
      progress: null,
      episode: episodeDetail(),
    });
    expect(ep).toMatchObject({ kind: "episode", id: "e1", durationMs: null, coverId: "p1" });
    const sermon = spokenShareTarget({
      targetType: "book",
      id: "s1",
      title: "T",
      subtitle: "Rev",
      durationMs: 5000,
      coverUrl: null,
      files: [],
      chapters: [],
      speedKey: "s1",
      progress: null,
      book: { libraryId: "ls", coverHash: null } as never,
    });
    expect(sermon).toMatchObject({ kind: "sermon", durationMs: 5000 });
  });
});

describe("episode sheet", () => {
  beforeEach(() => {
    vi.spyOn(api, "episode").mockResolvedValue(episodeDetail());
  });

  it("has no Share button while sharing is off", () => {
    render(EpisodeSheet, { ep: episode(), onclose: vi.fn() });
    expect(screen.queryByRole("button", { name: "Share a clip" })).toBeNull();
  });

  it("has one when sharing is on; it closes the sheet and opens the Share sheet", async () => {
    sharesStore.limits = { ...LIMITS };
    const onclose = vi.fn();
    render(EpisodeSheet, { ep: episode({ id: "e5", title: "Lamp" }), onclose });
    await fireEvent.click(screen.getByRole("button", { name: "Share a clip" }));
    expect(onclose).toHaveBeenCalled();
    expect(sharesStore.target).toMatchObject({ kind: "episode", id: "e5", title: "Lamp" });
  });
});

describe("the Share playlist menu entry", () => {
  const detail = { id: "p1", name: "Road trip", coverAlbumId: null, coverHash: null };
  const target = (
    tracks = [{ durationMs: 30_000 }, { durationMs: 90_000 }],
    total = tracks.length,
  ) => playlistShareTarget(detail, tracks, total);

  it("is absent when sharing is off, unknown, or the playlist size limit is 0", () => {
    expect(playlistShareMenuItems(target())).toEqual([]);
    sharesStore.limits = { ...LIMITS, enabled: false };
    expect(playlistShareMenuItems(target())).toEqual([]);
    sharesStore.limits = { ...LIMITS, maxPlaylistTracks: 0 };
    expect(playlistShareMenuItems(target())).toEqual([]);
  });

  it("is absent for an empty playlist", () => {
    sharesStore.limits = { ...LIMITS };
    expect(playlistShareMenuItems(target([], 0))).toEqual([]);
  });

  it("is one 'Share playlist' item that opens the sheet", () => {
    sharesStore.limits = { ...LIMITS };
    const items = playlistShareMenuItems(target());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ label: "Share playlist", icon: "share", disabled: false });
    items[0]?.onselect();
    expect(sharesStore.target).toMatchObject({
      kind: "playlist",
      id: "p1",
      playlist: { trackCount: 2, longestMs: 90_000, liked: false },
    });
  });

  it("is disabled offline and says why", () => {
    sharesStore.limits = { ...LIMITS };
    session.onlineFlag = false;
    expect(playlistShareMenuItems(target())[0]).toMatchObject({
      disabled: true,
      hint: SHARE_OFFLINE_HINT,
    });
  });

  it("does not know the longest song when only part of the list is loaded", () => {
    expect(target([{ durationMs: 30_000 }], 5).playlist?.longestMs).toBeNull();
  });

  it("marks Liked Songs", () => {
    const t = playlistShareTarget({ ...detail, id: "liked", name: "Liked Songs" }, [], 0);
    expect(t.playlist?.liked).toBe(true);
  });
});
