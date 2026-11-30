import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  return { ...real, api: { album: vi.fn(), playlist: vi.fn() } };
});

import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { downloads } from "$lib/offline/downloads.svelte";
import type { MusicDownloadRecord } from "$lib/offline/idb";
import { musicDownloads } from "$lib/offline/music-downloads.svelte";
import { album, playlist, track } from "$lib/testing/music-fixtures";
import Downloads from "./+page.svelte";

const a = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

function mrec(kind: "album" | "playlist", id: string, over: Partial<MusicDownloadRecord> = {}) {
  const ts = [track({ id: "t1" }), track({ id: "t2" })];
  return {
    userId: "u",
    kind,
    targetId: id,
    status: "complete",
    via: "foreground",
    files: ts.map((t) => ({ trackId: t.id, size: 1000, bytesDone: 1000, done: true })),
    snapshot:
      kind === "album"
        ? album(id, ts, { title: "Nocturnes", albumArtist: { id: "ch", name: "Chopin" } })
        : playlist(id, ts, { name: "Road trip" }),
    bytesTotal: 2000,
    addedAt: 1,
    ...over,
  } as MusicDownloadRecord;
}

function setup(records: MusicDownloadRecord[], extra: Record<string, unknown> = {}) {
  const d = downloads as unknown as Record<string, unknown>;
  d.records = [];
  d.refreshStorage = vi.fn();
  d.removeAll = vi.fn();
  const m = musicDownloads as unknown as Record<string, unknown>;
  m.records = records;
  m.statusOf = (k: string, id: string) =>
    records.find((r) => r.kind === k && r.targetId === id)?.status ?? "none";
  m.progressOf = () => ({
    bytesDone: 500,
    bytesTotal: 2000,
    pct: 25,
    tracksDone: 1,
    tracksTotal: 2,
  });
  m.isStale = (k: string, f: { updatedAt?: number }) =>
    k === "playlist" && (f.updatedAt ?? 0) > 100;
  m.remove = vi.fn();
  m.removeAll = vi.fn();
  m.update = vi.fn();
  m.markGone = vi.fn();
  m.pause = vi.fn();
  m.resume = vi.fn();
  m.cancel = vi.fn();
  Object.assign(m, extra);
}

beforeEach(() => {
  vi.clearAllMocks();
  session.onlineFlag = true;
  session.networkFailed = false;
});
afterEach(cleanup);

describe("Downloads: music groups", () => {
  it("lists Albums and Playlists with track counts and sizes, and removes after confirming", async () => {
    setup([mrec("album", "al1"), mrec("playlist", "p1")]);
    a.album.mockResolvedValue(album("al1", [track({ id: "t1" }), track({ id: "t2" })]));
    a.playlist.mockResolvedValue(
      playlist("p1", [track({ id: "t1" }), track({ id: "t2" })], { updatedAt: 100 }),
    );
    render(Downloads);
    expect(screen.getByRole("list", { name: "Albums" })).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Playlists" })).toBeInTheDocument();
    expect(screen.getByText("Chopin · 2 tracks · 2 KB")).toBeInTheDocument();
    expect(screen.queryByText(/Nothing is downloaded/)).toBeNull();
    await fireEvent.click(screen.getByLabelText("Remove download of Road trip"));
    expect(musicDownloads.remove).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(musicDownloads.remove).toHaveBeenCalledWith("playlist", "p1");
  });

  it("offers Update when the server copy is newer", async () => {
    setup([mrec("playlist", "p1")]);
    const fresh = playlist("p1", [track({ id: "t1" })], { updatedAt: 300 });
    a.playlist.mockResolvedValue(fresh);
    render(Downloads);
    const btn = await screen.findByRole("button", { name: "Update download of Road trip" });
    expect(screen.getByText("Playlist changed. Update to match.")).toBeInTheDocument();
    await fireEvent.click(btn);
    expect(musicDownloads.update).toHaveBeenCalledWith("playlist", fresh);
  });

  it("marks a 404 as no longer on the server", async () => {
    setup([mrec("album", "al1", { gone: true })]);
    a.album.mockRejectedValue(new ApiError({ kind: "http", status: 404, code: "not_found" }));
    render(Downloads);
    expect(screen.getByText("No longer on the server")).toBeInTheDocument();
    await waitFor(() => expect(musicDownloads.markGone).toHaveBeenCalledWith("album", "al1"));
  });

  it("does not ask the server while offline", () => {
    session.onlineFlag = false;
    setup([mrec("album", "al1")]);
    render(Downloads);
    expect(a.album).not.toHaveBeenCalled();
  });

  it("shows active music downloads with progress, track counts and the path tag", async () => {
    setup([mrec("album", "al1", { status: "downloading", via: "bgfetch" })]);
    render(Downloads);
    expect(screen.getByRole("heading", { name: "Downloading music" })).toBeInTheDocument();
    expect(screen.getByText("In background")).toBeInTheDocument();
    expect(screen.getByText(/1 of 2 tracks/)).toBeInTheDocument();
    await fireEvent.click(screen.getByLabelText("Cancel download of Nocturnes"));
    expect(musicDownloads.cancel).toHaveBeenCalledWith("album", "al1");
  });

  it("Remove all downloads includes music", async () => {
    setup([mrec("album", "al1")]);
    a.album.mockResolvedValue(album("al1", [track({ id: "t1" }), track({ id: "t2" })]));
    render(Downloads);
    await fireEvent.click(screen.getByRole("button", { name: "Remove all downloads" }));
    await fireEvent.click(screen.getByRole("button", { name: "Remove all" }));
    await waitFor(() => expect(musicDownloads.removeAll).toHaveBeenCalled());
    expect(downloads.removeAll).toHaveBeenCalled();
  });
});
