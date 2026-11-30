/**
 * Detail pages keep the book, album, playlist or episode in `$state`, which makes it a reactive
 * proxy. IndexedDB cannot clone a proxy, so a store that hands one to its manager makes every
 * download fail with DataCloneError before a byte is fetched. The stores must unwrap first.
 */
import type { EpisodeDetail, ItemDetail } from "@soundbucket/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { downloads } from "./downloads.svelte";
import { episodeDownloads } from "./episode-downloads.svelte";
import type { MusicDetail } from "./music-downloads";
import { musicDownloads } from "./music-downloads.svelte";

const save = vi.hoisted(() => ({ ok: true }));
vi.mock("./opfs", async (orig) => ({
  ...(await orig<typeof import("./opfs")>()),
  canSaveFiles: () => save.ok,
}));

function reactive<T extends object>(v: T): T {
  const s = $state(v);
  return s;
}

/** What IndexedDB does to a value it stores. Throws DataCloneError on a proxy. */
const storable = (v: unknown) => () => structuredClone(v);

afterEach(() => {
  vi.restoreAllMocks();
  save.ok = true;
});

describe("download stores hand plain data to IndexedDB", () => {
  it("the test's reactive object really is unclonable", () => {
    expect(storable(reactive({ id: "x", files: [{ id: "f" }] }))).toThrow();
  });

  it("books", async () => {
    const spy = vi.spyOn(downloads.manager, "start").mockResolvedValue(undefined);
    await downloads.start(reactive({ id: "b1", files: [{ id: "f1" }] }) as unknown as ItemDetail);
    expect(storable(spy.mock.calls[0]?.[0])).not.toThrow();
  });

  it("albums, playlists and refreshed snapshots", async () => {
    const start = vi.spyOn(musicDownloads.manager, "start").mockResolvedValue(undefined);
    const update = vi.spyOn(musicDownloads.manager, "update").mockResolvedValue(undefined);
    const album = () => reactive({ id: "a1", tracks: [{ id: "t1" }] }) as unknown as MusicDetail;
    await musicDownloads.start("album", album());
    await musicDownloads.update("album", album());
    expect(storable(start.mock.calls[0]?.[1])).not.toThrow();
    expect(storable(update.mock.calls[0]?.[1])).not.toThrow();
  });

  it("podcast episodes", async () => {
    const start = vi.spyOn(episodeDownloads.manager, "start").mockResolvedValue(undefined);
    const snap = vi.spyOn(episodeDownloads.manager, "updateSnapshot").mockResolvedValue(undefined);
    const ep = () => reactive({ id: "e1", title: "Ep" }) as unknown as EpisodeDetail;
    await episodeDownloads.start(ep(), { showTitle: "Show", coverHash: null, keepVideo: false });
    await episodeDownloads.updateSnapshot(ep(), "Show", null);
    expect(storable(start.mock.calls[0]?.[0])).not.toThrow();
    expect(storable(snap.mock.calls[0]?.[0])).not.toThrow();
  });

  it("browsers that cannot write files get a clear message instead of a retry loop", async () => {
    save.ok = false;
    const spy = vi.spyOn(musicDownloads.manager, "start").mockResolvedValue(undefined);
    await expect(
      musicDownloads.start("album", { id: "a" } as unknown as MusicDetail),
    ).rejects.toMatchObject({ kind: "unsupported", message: expect.stringMatching(/iOS 26/) });
    await expect(downloads.start({ id: "b" } as unknown as ItemDetail)).rejects.toMatchObject({
      kind: "unsupported",
    });
    expect(spy).not.toHaveBeenCalled();
  });
});
