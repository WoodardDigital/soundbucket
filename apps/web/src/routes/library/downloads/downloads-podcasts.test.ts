import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ removeByHand: vi.fn(), episode: vi.fn() }));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { album: vi.fn(), playlist: vi.fn(), episode: (...a: unknown[]) => h.episode(...a) },
}));
vi.mock("$lib/podcasts/actions", () => ({
  removeDownloadByHand: (...a: unknown[]) => h.removeByHand(...a),
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { downloads } from "$lib/offline/downloads.svelte";
import { episodeDownloads } from "$lib/offline/episode-downloads.svelte";
import { musicDownloads } from "$lib/offline/music-downloads.svelte";
import { episodeDetail } from "$lib/testing/podcast-fixtures";
import Downloads from "./+page.svelte";

const rec = (id: string, over: Record<string, unknown> = {}) => ({
  userId: "u1",
  episodeId: id,
  status: "complete",
  via: "foreground",
  file: { size: 46_000_000, bytesDone: 46_000_000, done: true },
  snapshot: {
    episode: episodeDetail({ id, title: `Episode ${id}`, podcastId: "p1" }),
    showTitle: "Field Notes",
    coverHash: null,
  },
  bytesTotal: 46_000_000,
  audioOnly: true,
  auto: false,
  addedAt: 1,
  ...over,
});

function setEpisodes(records: unknown[]) {
  episodeDownloads.records = records as never;
  const recs = (episodeDownloads.manager as unknown as { recs: Map<string, unknown> }).recs;
  recs.clear();
  for (const r of records as { episodeId: string }[]) recs.set(r.episodeId, r);
}

beforeEach(() => {
  vi.clearAllMocks();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = { id: "u1", username: "lee", libraries: [] } as never;
  const d = downloads as unknown as Record<string, unknown>;
  d.records = [];
  d.refreshStorage = vi.fn();
  d.setWifiOnly = vi.fn();
  d.removeAll = vi.fn();
  const m = musicDownloads as unknown as Record<string, unknown>;
  m.records = [];
  m.setWifiOnly = vi.fn();
  m.removeAll = vi.fn();
  episodeDownloads.setWifiOnly = vi.fn();
  episodeDownloads.removeAll = vi.fn();
  setEpisodes([]);
});
afterEach(() => {
  cleanup();
  setEpisodes([]);
});

describe("Downloads: podcast episodes", () => {
  it("has a Podcast episodes group with show, size and Auto", async () => {
    setEpisodes([rec("a"), rec("b", { auto: true })]);
    render(Downloads);
    const list = await screen.findByRole("list", { name: "Podcast episodes" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Episode a");
    expect(rows[0]).toHaveTextContent("Field Notes · 46 MB");
    expect(rows[0]).not.toHaveTextContent("Auto");
    expect(rows[1]).toHaveTextContent("Field Notes · 46 MB · Auto");
    expect(screen.queryByText(/Nothing is downloaded/)).toBeNull();
  });

  it("Remove asks first, then removes by hand", async () => {
    setEpisodes([rec("a")]);
    render(Downloads);
    await fireEvent.click(
      await screen.findByRole("button", { name: "Remove download of Episode a" }),
    );
    expect(h.removeByHand).not.toHaveBeenCalled();
    expect(await screen.findByText(/will be deleted from this phone/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(h.removeByHand).toHaveBeenCalledWith("a");
  });

  it("active episode downloads show progress, the In background/In app tag and Preparing audio", async () => {
    setEpisodes([
      rec("a", { status: "downloading", via: "bgfetch" }),
      rec("b", { status: "preparing" }),
      rec("c", { status: "error", error: "Download failed, tap to retry" }),
    ]);
    render(Downloads);
    const list = await screen.findByRole("list", { name: "Downloading podcast episodes" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("In background");
    expect(rows[1]).toHaveTextContent("Preparing audio");
    expect(rows[2]).toHaveTextContent("Download failed, tap to retry");
    expect(
      within(rows[2] as HTMLElement).getByRole("button", { name: "Retry" }),
    ).toBeInTheDocument();
    expect(within(rows[0] as HTMLElement).getByRole("progressbar")).toBeInTheDocument();
  });

  it("an unsupported-audio failure offers no retry", async () => {
    setEpisodes([
      rec("v", {
        status: "error",
        error: "Audio can't be extracted. Stream it instead.",
        note: "unsupported_audio_codec",
      }),
    ]);
    render(Downloads);
    expect(
      await screen.findByText("Audio can't be extracted. Stream it instead."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("refreshes stale snapshots when online and marks a 404 as gone without deleting the copy", async () => {
    setEpisodes([rec("old1"), rec("gone1"), rec("fresh1", { addedAt: Date.now() })]);
    const marked: string[] = [];
    const upd: string[] = [];
    vi.spyOn(episodeDownloads, "markGone").mockImplementation(async (id) => void marked.push(id));
    vi.spyOn(episodeDownloads, "updateSnapshot").mockImplementation(
      async (ep) => void upd.push(ep.id),
    );
    h.episode.mockImplementation(async (id: string) => {
      if (id === "gone1") throw new ApiError({ kind: "http", status: 404, code: "not_found" });
      return episodeDetail({ id });
    });
    render(Downloads);
    await vi.waitFor(() => expect(marked).toEqual(["gone1"]));
    expect(upd).toEqual(["old1"]); // the fresh one is left alone
    expect(episodeDownloads.completed).toHaveLength(3); // nothing deleted
  });

  it("does not touch the server when offline", async () => {
    session.onlineFlag = false;
    setEpisodes([rec("old1")]);
    render(Downloads);
    await screen.findByRole("list", { name: "Podcast episodes" });
    expect(h.episode).not.toHaveBeenCalled();
  });

  it("a copy whose episode left the server says so and stays", async () => {
    setEpisodes([rec("a", { gone: true })]);
    render(Downloads);
    expect(await screen.findByText("No longer on the server")).toBeInTheDocument();
  });

  it("the Remove finished podcast episodes select offers the four settings and explains the choice", async () => {
    const spy = vi.spyOn(episodeDownloads, "setRemoveFinished").mockResolvedValue(undefined);
    render(Downloads);
    const select = await screen.findByLabelText("Remove finished podcast episodes");
    expect(select).toHaveValue("never");
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual([
      "Never",
      "Right after finishing",
      "1 day after finishing",
      "7 days after finishing",
    ]);
    expect(screen.getByText("Finished episodes stay until you remove them.")).toBeInTheDocument();
    await fireEvent.change(select, { target: { value: "7d" } });
    expect(spy).toHaveBeenCalledWith("7d");
  });

  it("Remove all downloads includes episodes", async () => {
    setEpisodes([rec("a")]);
    render(Downloads);
    await fireEvent.click(await screen.findByRole("button", { name: "Remove all downloads" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Remove all" }));
    await vi.waitFor(() => expect(episodeDownloads.removeAll).toHaveBeenCalled());
  });

  it("the Wi-Fi switch applies to episodes too", async () => {
    render(Downloads);
    await fireEvent.click(await screen.findByRole("switch"));
    expect(episodeDownloads.setWifiOnly).toHaveBeenCalled();
  });
});
