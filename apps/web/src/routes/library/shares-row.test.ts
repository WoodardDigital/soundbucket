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
import { sharesStore } from "$lib/shares/store.svelte";
import Library from "./+page.svelte";

beforeEach(() => {
  session.me = { isAdmin: false, libraries: [] } as never;
  sharesStore.reset();
});
afterEach(cleanup);

describe("Library: My shares row", () => {
  it("is hidden while sharing is off", () => {
    render(Library);
    expect(screen.queryByTestId("shares-row")).toBeNull();
  });

  it("links to My shares when sharing is on", () => {
    sharesStore.limits = {
      enabled: true,
      minMs: 5000,
      maxMusicMs: 60_000,
      maxSpokenMs: 300_000,
      ttlDays: 30,
      maxActive: 100,
      maxPlaylistTracks: 200,
    };
    render(Library);
    expect(screen.getByRole("link", { name: /My shares/ })).toHaveAttribute(
      "href",
      "/library/shares",
    );
  });
});
