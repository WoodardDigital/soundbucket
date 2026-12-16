import { cleanup, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const { home, loadById } = vi.hoisted(() => ({ home: vi.fn(), loadById: vi.fn() }));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { home },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: { completed: [], isDownloaded: () => false, recordOf: () => undefined },
}));
vi.mock("$lib/player/engine.svelte", () => ({
  player: { loadById, openFull: vi.fn() },
}));

import { session } from "$lib/auth/session.svelte";
import { progressStore } from "$lib/progress.svelte";
import { sermon } from "$lib/testing/sermon-fixtures";
import Home from "./+page.svelte";

const libs = [
  { id: "l1", name: "Books", kind: "book", role: "listener", canDownload: true },
  { id: "l2", name: "Messages", kind: "sermon", bookLayout: "folders", role: "listener" },
];
const card = (over = {}) => ({
  ...sermon({
    id: "s9",
    title: "Hope Rising",
    progress: { positionMs: 600_000, durationMs: 2_400_000, played: false, updatedAt: 9 },
  }),
  kind: "sermon" as const,
  ...over,
});

beforeEach(() => {
  home.mockReset();
  loadById.mockReset();
  progressStore.clear();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = { username: "lee", displayName: "Lee", libraries: libs } as never;
});

describe("Home sermon cards", () => {
  it("shows a Continue listening sermon with its preacher, linking to /sermons/<id>", async () => {
    home.mockResolvedValue({ continueListening: [card()], recentlyAdded: [] });
    render(Home);
    const link = await screen.findByRole("link", { name: /Hope Rising/ });
    expect(link).toHaveAttribute("href", "/sermons/s9");
    expect(within(link).getByText(/Pastor Example · 30m left/)).toBeInTheDocument();
    expect(progressStore.get("s9")?.positionMs).toBe(600_000);
  });

  it("plays a sermon card through the player by id", async () => {
    home.mockResolvedValue({ continueListening: [card()], recentlyAdded: [] });
    loadById.mockResolvedValue(undefined);
    render(Home);
    (await screen.findByRole("button", { name: "Play Hope Rising" })).click();
    await vi.waitFor(() => expect(loadById).toHaveBeenCalledWith("s9", { autoplay: true }));
  });

  it("renders sermon cards from the server's rows too", async () => {
    home.mockResolvedValue({
      continueListening: [card()],
      recentlyAdded: [],
      rows: [
        {
          id: "continue",
          kind: "continue",
          title: "Continue listening",
          items: [
            {
              ...card(),
              type: "sermon",
              subtitle: "Pastor Example",
              progress: { positionMs: 600_000, durationMs: 2_400_000, updatedAt: 9 },
            },
          ],
        },
      ],
    });
    render(Home);
    expect(await screen.findByRole("heading", { name: "Continue listening" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Hope Rising/ })).toHaveAttribute(
      "href",
      "/sermons/s9",
    );
  });
});
