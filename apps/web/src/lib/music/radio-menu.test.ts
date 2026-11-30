/** "Start radio": the shared menu entry, the start function and the Songs tab row menu. */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  tracks: vi.fn(),
  likeIds: vi.fn(),
  startRadio: vi.fn(),
}));

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: h,
}));
vi.mock("./play", () => ({ playAlbumFrom: vi.fn(), playTracks: vi.fn() }));
vi.mock("$lib/player/music-engine.svelte", () => ({
  musicPlayer: { startRadio: (...a: unknown[]) => h.startRadio(...a) },
}));

import { session } from "$lib/auth/session.svelte";
import { track } from "$lib/testing/music-fixtures";
import { toast } from "$lib/ui/toast.svelte";
import { RADIO_OFFLINE_HINT, radioMenuItem, startRadio, trackSeed } from "./radio-menu";
import SongsTab from "./SongsTab.svelte";

beforeEach(() => {
  vi.clearAllMocks();
  toast.items = [];
  session.me = { id: "u1" } as never;
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  h.startRadio.mockResolvedValue(true);
  h.likeIds.mockResolvedValue({ ids: [], updatedAt: null });
  h.tracks.mockResolvedValue({
    tracks: [track({ id: "t1", title: "One" }), track({ id: "t2", title: "Two" })],
    total: 2,
  });
});
afterEach(cleanup);

describe("radioMenuItem and startRadio", () => {
  it("builds the entry and starts a radio from the seed", () => {
    const it = radioMenuItem(trackSeed("t9"));
    expect(it).toMatchObject({ label: "Start radio", disabled: false });
    it.onselect();
    expect(h.startRadio).toHaveBeenCalledWith({ type: "track", id: "t9" });
  });

  it("is disabled offline with the hint, and starting says so without a request", async () => {
    session.onlineFlag = false;
    const it = radioMenuItem({ type: "liked" });
    expect(it).toMatchObject({ disabled: true, hint: RADIO_OFFLINE_HINT });
    expect(await startRadio({ type: "liked" })).toBe(false);
    expect(h.startRadio).not.toHaveBeenCalled();
    expect(toast.items.map((t) => t.text)).toContain("Radio needs a connection.");
  });

  it("tells the listener when the request fails or finds nothing", async () => {
    h.startRadio.mockRejectedValueOnce(new Error("net"));
    expect(await startRadio({ type: "album", id: "a" })).toBe(false);
    h.startRadio.mockResolvedValueOnce(false);
    expect(await startRadio({ type: "album", id: "a" })).toBe(false);
    expect(toast.items).toHaveLength(2);
  });
});

describe("Songs tab", () => {
  it("the row menu offers Start radio for that track", async () => {
    render(SongsTab);
    await fireEvent.click(await screen.findByRole("button", { name: "More for Two" }));
    await fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Start radio" }),
    );
    expect(h.startRadio).toHaveBeenCalledWith({ type: "track", id: "t2" });
  });
});
