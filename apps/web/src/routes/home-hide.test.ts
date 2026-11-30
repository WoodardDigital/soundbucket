import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { home, hide, unhide, record } = vi.hoisted(() => ({
  home: vi.fn(),
  hide: vi.fn(),
  unhide: vi.fn(),
  record: vi.fn(),
}));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: {
    home,
    hideHomeEpisodes: hide,
    unhideHomeEpisode: unhide,
    episode: vi.fn().mockRejectedValue(new Error("none")),
  },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: { completed: [], isDownloaded: () => false, recordOf: () => undefined },
}));
vi.mock("$lib/player/engine.svelte", () => ({
  player: { loadById: vi.fn(), loadEpisodeById: vi.fn(), openFull: vi.fn() },
}));
vi.mock("$lib/sync-runtime.svelte", async (orig) => ({
  ...(await orig<typeof import("$lib/sync-runtime.svelte")>()),
  syncRuntime: { recordProgress: record },
}));

import { session } from "$lib/auth/session.svelte";
import { episode, podcastLib } from "$lib/testing/podcast-fixtures";
import { toast } from "$lib/ui/toast.svelte";
import Home from "./+page.svelte";

afterEach(() => {
  cleanup();
  toast.items = [];
});

const epStarted = episode({
  id: "ec1",
  title: "Night trains",
  podcastTitle: "Field Notes",
  durationMs: 40 * 60_000,
  progress: { positionMs: 12 * 60_000, durationMs: 40 * 60_000, isFinished: false, updatedAt: 9 },
});

beforeEach(() => {
  vi.clearAllMocks();
  hide.mockResolvedValue(undefined);
  unhide.mockResolvedValue(undefined);
  record.mockResolvedValue(undefined);
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = { username: "lee", displayName: "Lee", libraries: [podcastLib()] } as never;
  home.mockResolvedValue({
    continueListening: [epStarted],
    recentlyAdded: [],
    shortcuts: [],
    newEpisodes: [
      episode({ id: "n1", title: "The lighthouse keepers" }),
      episode({ id: "n2", title: "Tide tables", podcastTitle: "Harbour Radio", podcastId: "p5" }),
    ],
  });
});

const more = (title: string) => screen.findByRole("button", { name: `More options for ${title}` });

describe("Home: remove and clear", () => {
  it("More > Remove from Home hides the row, calls the API, and Undo restores it", async () => {
    render(Home);
    await fireEvent.click(await more("Tide tables"));
    await fireEvent.click(await screen.findByRole("button", { name: "Remove from Home" }));
    expect(hide).toHaveBeenCalledWith(["n2"]);
    expect(screen.queryByRole("button", { name: "Play Tide tables" })).toBeNull();
    expect(screen.getByRole("button", { name: "Play The lighthouse keepers" })).toBeInTheDocument();
    const undo = toast.items[toast.items.length - 1]?.action;
    expect(undo?.label).toBe("Undo");
    undo?.run();
    expect(unhide).toHaveBeenCalledWith("n2");
    expect(await screen.findByRole("button", { name: "Play Tide tables" })).toBeInTheDocument();
  });

  it("removes a Continue listening episode too", async () => {
    render(Home);
    await fireEvent.click(await more("Night trains"));
    await fireEvent.click(await screen.findByRole("button", { name: "Remove from Home" }));
    expect(hide).toHaveBeenCalledWith(["ec1"]);
    expect(screen.queryByRole("button", { name: "Play Night trains" })).toBeNull();
  });

  it("puts the row back and says so when the API fails", async () => {
    hide.mockRejectedValue(new Error("boom"));
    render(Home);
    await fireEvent.click(await more("Tide tables"));
    await fireEvent.click(await screen.findByRole("button", { name: "Remove from Home" }));
    expect(await screen.findByRole("button", { name: "Play Tide tables" })).toBeInTheDocument();
    expect(toast.items.some((t) => /Couldn't remove/.test(t.text))).toBe(true);
  });

  it("Clear hides every new episode in one call and Undo restores them", async () => {
    render(Home);
    await fireEvent.click(await screen.findByRole("button", { name: "Clear" }));
    expect(hide).toHaveBeenCalledTimes(1);
    expect(hide).toHaveBeenCalledWith(["n1", "n2"]);
    expect(screen.queryByRole("heading", { name: "New episodes" })).toBeNull();
    toast.items[toast.items.length - 1]?.action?.run();
    expect(unhide).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole("heading", { name: "New episodes" })).toBeInTheDocument();
  });

  it("Mark as played writes progress and drops the row", async () => {
    render(Home);
    await fireEvent.click(await more("Tide tables"));
    await fireEvent.click(await screen.findByRole("button", { name: "Mark as played" }));
    expect(record).toHaveBeenCalledWith(
      "n2",
      expect.objectContaining({ isFinished: true }),
      "episode",
    );
    expect(await screen.findByRole("button", { name: "Play The lighthouse keepers" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Play Tide tables" })).toBeNull();
    expect(hide).not.toHaveBeenCalled();
  });

  it("Select > Select all > Mark played writes every episode and drops them; Remove from Home hides in one call", async () => {
    render(Home);
    await screen.findByRole("heading", { name: "New episodes" });
    await fireEvent.click(screen.getAllByRole("button", { name: "Select" })[0] as HTMLElement);
    const bar = screen.getByRole("toolbar", { name: "Selected episodes" });
    await fireEvent.click(screen.getByRole("checkbox", { name: "Select Tide tables" }));
    expect(bar).toHaveTextContent("1 selected");
    await fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(bar).toHaveTextContent("3 selected");
    await fireEvent.click(screen.getByRole("button", { name: "Remove from Home" }));
    await vi.waitFor(() => expect(hide).toHaveBeenCalledWith(["ec1", "n1", "n2"]));
    expect(screen.queryByRole("toolbar", { name: "Selected episodes" })).toBeNull();
  });

  it("multi-select Mark played drops the rows", async () => {
    render(Home);
    await screen.findByRole("heading", { name: "New episodes" });
    await fireEvent.click(screen.getAllByRole("button", { name: "Select" })[0] as HTMLElement);
    await fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    await fireEvent.click(screen.getByRole("button", { name: "Mark played" }));
    await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(3));
    await vi.waitFor(() =>
      expect(screen.queryByRole("heading", { name: "New episodes" })).toBeNull(),
    );
    expect(hide).not.toHaveBeenCalled();
  });
});
