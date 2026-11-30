import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
const h = vi.hoisted(() => ({ updatePreferences: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { sessions: vi.fn(async () => ({ sessions: [] })), me: vi.fn(), ...h },
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { musicAutoplay } from "$lib/music/autoplay-pref";
import Account from "./+page.svelte";

afterEach(cleanup);
const lib = (id: string, name: string, kind: string) => ({
  id,
  name,
  kind,
  role: "listener",
  canDownload: true,
});

beforeEach(() => {
  h.updatePreferences.mockReset();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = {
    id: "u",
    username: "ben",
    displayName: "Ben",
    isAdmin: false,
    totpEnabled: false,
    libraries: [
      lib("b1", "Fiction", "book"),
      lib("b2", "Non-fiction", "book"),
      lib("m1", "Main", "music"),
      lib("m2", "Vinyl", "music"),
    ],
    preferences: { homeFilter: "books" },
  } as never;
  render(Account);
});

describe("Playback", () => {
  const LABEL = "Autoplay similar music when an album or playlist ends";

  it("autoplay is on by default and the reader says so", () => {
    expect(musicAutoplay(undefined)).toBe(true);
    expect(musicAutoplay({})).toBe(true);
    expect(musicAutoplay({ musicAutoplay: false })).toBe(false);
    expect(screen.getByLabelText(LABEL)).toBeChecked();
  });

  it("saves the choice through the API and updates the session", async () => {
    h.updatePreferences.mockResolvedValue({
      preferences: { homeFilter: "books", musicAutoplay: false },
    });
    await fireEvent.click(screen.getByLabelText(LABEL));
    expect(h.updatePreferences).toHaveBeenCalledWith({ musicAutoplay: false });
    await waitFor(() => expect(session.prefs.musicAutoplay).toBe(false));
    expect(screen.getByLabelText(LABEL)).not.toBeChecked();
  });

  it("puts the box back when the save fails", async () => {
    h.updatePreferences.mockRejectedValue(new ApiError({ kind: "network" }));
    const box = screen.getByLabelText(LABEL) as HTMLInputElement;
    await fireEvent.click(box);
    await waitFor(() => expect(box.checked).toBe(true));
    expect(session.prefs.musicAutoplay).toBeUndefined();
  });
});

describe("Default views", () => {
  it("shows the saved values and offers only libraries of the matching kind", () => {
    const card = within(screen.getByTestId("default-views"));
    expect(card.getByLabelText("Home opens on")).toHaveValue("books");
    expect(card.queryByRole("option", { name: "Podcasts" })).toBeNull();
    const books = within(card.getByLabelText("Books library"));
    expect(books.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "All libraries",
      "Fiction",
      "Non-fiction",
    ]);
    const music = within(card.getByLabelText("Music library"));
    expect(music.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "All libraries",
      "Main",
      "Vinyl",
    ]);
    expect(card.getByLabelText("Music opens on")).toHaveValue("overview");
  });

  it("saves a change through the API and updates the session", async () => {
    h.updatePreferences.mockResolvedValue({
      preferences: { homeFilter: "books", musicLibrary: "m2" },
    });
    await fireEvent.change(screen.getByLabelText("Music library"), { target: { value: "m2" } });
    expect(h.updatePreferences).toHaveBeenCalledWith({ musicLibrary: "m2" });
    await waitFor(() => expect(session.prefs.musicLibrary).toBe("m2"));
    h.updatePreferences.mockResolvedValue({
      preferences: { homeFilter: "books", musicLibrary: null },
    });
    await fireEvent.change(screen.getByLabelText("Music library"), { target: { value: "" } });
    expect(h.updatePreferences).toHaveBeenLastCalledWith({ musicLibrary: null });
  });

  it("reverts the control when the save fails", async () => {
    h.updatePreferences.mockRejectedValue(
      new ApiError({ kind: "http", status: 400, code: "invalid_library" }),
    );
    const sel = screen.getByLabelText("Music opens on") as HTMLSelectElement;
    await fireEvent.change(sel, { target: { value: "songs" } });
    await waitFor(() => expect(sel.value).toBe("overview"));
    expect(session.prefs.musicView).toBeUndefined();
  });
});
