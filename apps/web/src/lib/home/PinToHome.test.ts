import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ homeLayout: vi.fn(), pinToHome: vi.fn(), unpinFromHome: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { homeLayout: h.homeLayout, pinToHome: h.pinToHome, unpinFromHome: h.unpinFromHome },
}));

import type { HomeLayout, Pin } from "@soundbucket/api";
import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { toast } from "$lib/ui/toast.svelte";
import PinToHome from "./PinToHome.svelte";
import { homeLayout } from "./store.svelte";

afterEach(() => {
  cleanup();
  toast.items = [];
});

const album: Pin = { type: "album", id: "al1" };
const res = (layout: HomeLayout) => ({ layout, isDefault: false, updatedAt: 1 });
const twoRows: HomeLayout = {
  version: 1,
  rows: [
    { id: "a", kind: "pinned", title: "Morning", pins: [] },
    { id: "b", kind: "pinned", title: "Evening", pins: [] },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  homeLayout.loaded = false;
  homeLayout.layout = { version: 1, rows: [] };
  session.onlineFlag = true;
  session.networkFailed = false;
  h.homeLayout.mockResolvedValue(res({ version: 1, rows: [] }));
});

describe("Pin to Home", () => {
  it("pins to the first pinned row (no row id) and flips to Unpin", async () => {
    h.pinToHome.mockResolvedValue(
      res({ version: 1, rows: [{ id: "a", kind: "pinned", pins: [album] }] }),
    );
    render(PinToHome, { pin: album });
    await fireEvent.click(await screen.findByRole("button", { name: "Pin to Home" }));
    await waitFor(() => expect(h.pinToHome).toHaveBeenCalledWith(album, undefined));
    expect(await screen.findByRole("button", { name: "Unpin from Home" })).toBeInTheDocument();
  });

  it("asks which row when there are several pinned rows", async () => {
    h.homeLayout.mockResolvedValue(res(twoRows));
    h.pinToHome.mockResolvedValue(
      res({
        version: 1,
        rows: [
          { id: "a", kind: "pinned", title: "Morning", pins: [] },
          { id: "b", kind: "pinned", title: "Evening", pins: [album] },
        ],
      }),
    );
    render(PinToHome, { pin: album });
    await fireEvent.click(await screen.findByRole("button", { name: "Pin to Home" }));
    const dialog = await screen.findByRole("dialog", { name: "Pin to which row?" });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Evening" }));
    await waitFor(() => expect(h.pinToHome).toHaveBeenCalledWith(album, "b"));
  });

  it("unpins what is already pinned", async () => {
    h.homeLayout.mockResolvedValue(
      res({ version: 1, rows: [{ id: "a", kind: "pinned", pins: [album] }] }),
    );
    h.unpinFromHome.mockResolvedValue(
      res({ version: 1, rows: [{ id: "a", kind: "pinned", pins: [] }] }),
    );
    render(PinToHome, { pin: album });
    await fireEvent.click(await screen.findByRole("button", { name: "Unpin from Home" }));
    await waitFor(() => expect(h.unpinFromHome).toHaveBeenCalledWith(album));
    expect(await screen.findByRole("button", { name: "Pin to Home" })).toBeInTheDocument();
  });

  it("says when a row is full", async () => {
    h.pinToHome.mockRejectedValue(
      new ApiError({ kind: "http", status: 409, code: "row_full", message: "full" }),
    );
    render(PinToHome, { pin: album });
    await fireEvent.click(await screen.findByRole("button", { name: "Pin to Home" }));
    await waitFor(() => expect(toast.items.at(-1)?.text).toBe("That row is full"));
  });

  it("is disabled offline", async () => {
    session.onlineFlag = false;
    render(PinToHome, { pin: album });
    expect(await screen.findByRole("button", { name: "Pin to Home" })).toBeDisabled();
  });
});
