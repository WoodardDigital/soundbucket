import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  return {
    ...real,
    api: {
      logout: vi.fn(),
      storageSummary: vi.fn(async () => ({ libraries: [], allowance: null })),
    },
  };
});
vi.mock("$lib/player/engine.svelte", () => ({ player: { unload: vi.fn() } }));

import { session } from "$lib/auth/session.svelte";
import Library from "./+page.svelte";

function displayMode(standalone: boolean) {
  window.matchMedia = vi.fn((q: string) => ({
    matches: standalone && q === "(display-mode: standalone)",
    media: q,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  session.me = { isAdmin: false, libraries: [] } as never;
});
afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).matchMedia;
});

describe("Library: Install the app row", () => {
  it("is listed after Downloads in a browser tab", () => {
    displayMode(false);
    render(Library);
    const rows = [...document.querySelectorAll("nav.list a.row")];
    const names = rows.map((r) => r.querySelector(".t")?.textContent);
    expect(names.indexOf("Install the app")).toBe(names.indexOf("Downloads") + 1);
    expect(screen.getByRole("link", { name: /Install the app/ })).toHaveAttribute(
      "href",
      "/library/install",
    );
    expect(screen.getByText("Add SoundBucket to your home screen")).toBeInTheDocument();
  });

  it("is hidden when the app is already installed", () => {
    displayMode(true);
    render(Library);
    expect(screen.queryByTestId("install-row")).toBeNull();
    expect(screen.queryByText("Install the app")).toBeNull();
  });
});
