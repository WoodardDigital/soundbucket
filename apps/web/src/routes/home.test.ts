import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const { home } = vi.hoisted(() => ({ home: vi.fn() }));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { home },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: { completed: [], isDownloaded: () => false, recordOf: () => undefined },
}));
vi.mock("$lib/player/engine.svelte", () => ({
  player: { loadById: vi.fn(), openFull: vi.fn() },
}));

import { session } from "$lib/auth/session.svelte";
import Home from "./+page.svelte";

const lib = { id: "l1", name: "Books", kind: "book", role: "listener", canDownload: true };
function book(id: string, title: string, progress: unknown = null) {
  return {
    id,
    libraryId: "l1",
    kind: "book" as const,
    title,
    subtitle: null,
    authors: [{ id: "a", name: "Author" }],
    narrators: [],
    series: [],
    durationMs: 10_000_000,
    coverHash: null,
    addedAt: 1,
    progress,
  };
}

beforeEach(() => {
  home.mockReset();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = { username: "lee", displayName: "Lee", libraries: [lib] } as never;
});

describe("Home", () => {
  it("has a Search icon that opens /search", async () => {
    home.mockResolvedValue({ continueListening: [], recentlyAdded: [book("b1", "Emma")] });
    render(Home);
    expect(await screen.findByRole("link", { name: "Search" })).toHaveAttribute("href", "/search");
  });

  it("asks for a shared library when the user has none", async () => {
    session.me = { username: "lee", displayName: "Lee", libraries: [] } as never;
    home.mockResolvedValue({ continueListening: [], recentlyAdded: [] });
    render(Home);
    expect(
      await screen.findByText("Ask an admin to share a library with you."),
    ).toBeInTheDocument();
  });

  it("says the library is being scanned when there are no books", async () => {
    home.mockResolvedValue({ continueListening: [], recentlyAdded: [] });
    render(Home);
    expect(await screen.findByText("Your library is being scanned.")).toBeInTheDocument();
  });

  it("hides Continue listening when nothing is started", async () => {
    home.mockResolvedValue({ continueListening: [], recentlyAdded: [book("b1", "Emma")] });
    render(Home);
    expect(await screen.findByRole("heading", { name: "Recently added" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Continue listening" })).toBeNull();
    expect(screen.getByRole("link", { name: "Account" })).toHaveAttribute(
      "href",
      "/library/account",
    );
  });

  it("shows progress for started books", async () => {
    const p = { positionMs: 5_000_000, durationMs: 10_000_000, isFinished: false, updatedAt: 5 };
    home.mockResolvedValue({
      continueListening: [book("b2", "Persuasion", p)],
      recentlyAdded: [],
    });
    render(Home);
    expect(await screen.findByRole("heading", { name: "Continue listening" })).toBeInTheDocument();
    expect(screen.getByText(/50% · 1h 23m left/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Play Persuasion" })).toBeInTheDocument();
  });
});
