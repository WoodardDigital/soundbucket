import type { SkipPrefsResponse } from "@soundbucket/api";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  skipPrefs: vi.fn(),
  putSkipDefault: vi.fn(),
  putShowSkip: vi.fn(),
  deleteShowSkip: vi.fn(),
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: h,
}));

import { toast } from "$lib/ui/toast.svelte";
import SkipSettings from "./SkipSettings.svelte";

const prefs = (): SkipPrefsResponse => ({
  default: { sponsor: "button", selfpromo: "button", intro: "off", outro: "off" },
  shows: {},
});

beforeEach(() => {
  vi.clearAllMocks();
  toast.items = [];
  h.skipPrefs.mockResolvedValue(prefs());
  h.putSkipDefault.mockResolvedValue({});
  h.putShowSkip.mockResolvedValue({});
  h.deleteShowSkip.mockResolvedValue(undefined);
});
afterEach(cleanup);

const group = (name: string) => screen.findByRole("group", { name });

describe("account default", () => {
  it("shows the member's default per category and saves a change", async () => {
    render(SkipSettings);
    const sponsors = await group("Sponsors");
    expect(within(sponsors).getByRole("button", { name: "Show a button" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(sponsors).queryByRole("button", { name: "Use my default" })).toBeNull();
    await fireEvent.click(within(sponsors).getByRole("button", { name: "Skip automatically" }));
    expect(h.putSkipDefault).toHaveBeenCalledWith({ sponsor: "auto" });
    expect(within(sponsors).getByRole("button", { name: "Skip automatically" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("goes back and says so when the save fails", async () => {
    h.putSkipDefault.mockRejectedValue(new Error("x"));
    render(SkipSettings);
    const intros = await group("Intros");
    await fireEvent.click(within(intros).getByRole("button", { name: "Skip automatically" }));
    await waitFor(() => expect(toast.items.at(-1)?.text).toBe("Couldn't save. Try again."));
    expect(within(intros).getByRole("button", { name: "Off" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("offers a retry when the prefs can't be loaded", async () => {
    h.skipPrefs.mockRejectedValueOnce(new Error("x"));
    render(SkipSettings);
    await fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await group("Sponsors")).toBeInTheDocument();
  });
});

describe("show override", () => {
  it("uses the default until a mode is picked, and 'Use my default' clears it", async () => {
    render(SkipSettings, { itemId: "s1" });
    const sponsors = await group("Sponsors");
    expect(within(sponsors).getByRole("button", { name: "Use my default" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(sponsors).getByText("Your default: Show a button")).toBeInTheDocument();
    await fireEvent.click(within(sponsors).getByRole("button", { name: "Off" }));
    expect(h.putShowSkip).toHaveBeenCalledWith("s1", { sponsor: "off" });
    await fireEvent.click(within(sponsors).getByRole("button", { name: "Use my default" }));
    expect(h.putShowSkip).toHaveBeenLastCalledWith("s1", { sponsor: null });
  });

  it("resets the whole show to the member's defaults", async () => {
    h.skipPrefs.mockResolvedValue({ ...prefs(), shows: { s1: { sponsor: "auto" } } });
    render(SkipSettings, { itemId: "s1" });
    await fireEvent.click(
      await screen.findByRole("button", { name: "Reset this show to my defaults" }),
    );
    expect(h.deleteShowSkip).toHaveBeenCalledWith("s1");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Reset this show to my defaults" })).toBeNull(),
    );
  });
});
