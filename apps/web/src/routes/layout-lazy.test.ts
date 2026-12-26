import { cleanup, render } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ loaded: [] as string[] }));

vi.mock("$app/navigation", () => ({
  goto: vi.fn(),
  beforeNavigate: vi.fn(),
  afterNavigate: vi.fn(),
}));
vi.mock("$app/state", () => ({ page: { url: new URL("http://x/"), params: {} } }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { playlists: vi.fn(async () => ({ playlists: [] })) },
}));
// Record when each on-demand piece is first imported.
vi.mock("$lib/shares/ShareSheet.svelte", async (orig) => {
  h.loaded.push("ShareSheet");
  return orig();
});
vi.mock("$lib/ui/MusicPlayerOverlay.svelte", async (orig) => {
  h.loaded.push("MusicPlayerOverlay");
  return orig();
});
vi.mock("$lib/upload/queue.svelte", async (orig) => {
  h.loaded.push("upload queue");
  return orig();
});

import { session } from "$lib/auth/session.svelte";
import Layout from "./+layout.svelte";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("root layout, on-demand pieces (D7)", () => {
  it("overlays and the Share sheet are not loaded at startup, only once the app is idle; the upload queue not at all", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    session.onlineFlag = true;
    session.status = "signed-in";
    session.me = {
      id: "u1",
      username: "levi",
      displayName: "Levi",
      isAdmin: false,
      libraries: [],
      preferences: {},
      uploads: { available: false },
    } as never;
    render(Layout, {
      children: createRawSnippet(() => ({ render: () => "<p>page body</p>" })),
    });
    expect(h.loaded).toEqual([]);
    await vi.waitFor(() => expect(h.loaded).toContain("ShareSheet"), { timeout: 4000 });
    expect(h.loaded).toContain("MusicPlayerOverlay");
    expect(h.loaded).not.toContain("upload queue");
  });
});
