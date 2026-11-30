/** The smart playlist editor sheet (8b.3). */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  previewSmartPlaylist: vi.fn(),
  createSmartPlaylist: vi.fn(),
  updatePlaylist: vi.fn(),
  musicSearch: vi.fn(),
}));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: h,
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { track } from "$lib/testing/music-fixtures";
import { toast } from "$lib/ui/toast.svelte";
import SmartPlaylistSheet from "./SmartPlaylistSheet.svelte";

const summary = {
  id: "sp1",
  name: "Mix",
  trackCount: 3,
  durationMs: 1,
  updatedAt: 1,
  kind: "smart",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  toast.items = [];
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  session.me = {
    id: "u1",
    libraries: [
      { id: "m1", name: "Main music", kind: "music" },
      { id: "m2", name: "Vinyl rips", kind: "music" },
      { id: "b1", name: "Books", kind: "book" },
    ],
  } as never;
  h.previewSmartPlaylist.mockResolvedValue({
    total: 42,
    tracks: [track({ id: "t1", title: "Alpha" }), track({ id: "t2", title: "Beta" })],
  });
  h.createSmartPlaylist.mockResolvedValue({ ...summary, skipped: 0 });
  h.updatePlaylist.mockResolvedValue(summary);
  h.musicSearch.mockResolvedValue({
    albums: [],
    artists: [],
    tracks: [],
    playlists: [],
    genres: [],
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const setField = (n: number, field: string) =>
  fireEvent.change(screen.getByLabelText(`Rule ${n} field`), { target: { value: field } });
const setOp = (n: number, op: string) =>
  fireEvent.change(screen.getByLabelText(`Rule ${n} operator`), { target: { value: op } });
const type = (label: string, value: string) =>
  fireEvent.input(screen.getByLabelText(label), { target: { value } });
const opsOf = (n: number) =>
  within(screen.getByLabelText(`Rule ${n} operator`))
    .getAllByRole("option")
    .map((o) => (o as HTMLOptionElement).value);

function open(playlist?: Parameters<typeof render<typeof SmartPlaylistSheet>>[1]) {
  return render(SmartPlaylistSheet, { props: { open: true, ...(playlist as object) } });
}

describe("value control per field", () => {
  it("text fields get a text input", async () => {
    open();
    for (const f of ["genre", "artist", "albumArtist", "album", "title"]) {
      await setField(1, f);
      const input = screen.getByLabelText("Rule 1 value");
      expect(input, f).toHaveAttribute("type", "text");
    }
  });

  it("year, plays and length get number inputs, between gets two", async () => {
    open();
    for (const f of ["year", "plays", "durationSec"]) {
      await setField(1, f);
      expect(screen.getByLabelText("Rule 1 value"), f).toHaveAttribute("type", "number");
    }
    await setOp(1, "between");
    expect(screen.getByLabelText("Rule 1 minimum")).toHaveAttribute("type", "number");
    expect(screen.getByLabelText("Rule 1 maximum")).toHaveAttribute("type", "number");
  });

  it("added and last played get days with presets; never needs no value", async () => {
    open();
    await setField(1, "added");
    expect(screen.getByLabelText("Rule 1 days")).toHaveAttribute("type", "number");
    const presets = within(screen.getByRole("group", { name: "Rule 1 day presets" }));
    expect(presets.getAllByRole("button").map((b) => b.textContent?.trim())).toEqual([
      "7 days",
      "30 days",
      "90 days",
      "365 days",
    ]);
    await setField(1, "lastPlayed");
    await setOp(1, "never");
    expect(screen.queryByLabelText("Rule 1 days")).toBeNull();
    expect(screen.getByText("No value needed")).toBeInTheDocument();
  });

  it("liked is a toggle, library lists the member's music libraries, album type a select", async () => {
    open();
    await setField(1, "liked");
    const toggle = screen.getByRole("switch", { name: "Rule 1 liked" });
    expect(toggle).toBeChecked();
    await fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();

    await setField(1, "library");
    const lib = screen.getByLabelText("Rule 1 library");
    expect(
      within(lib)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Choose a library", "Main music", "Vinyl rips"]);

    await setField(1, "albumType");
    const types = screen.getByLabelText("Rule 1 album type");
    expect(
      within(types)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["album", "ep", "single", "compilation"]);
  });

  it("offers only the valid operators for each field", async () => {
    open();
    expect(opsOf(1)).toEqual(["contains", "notContains", "is", "isNot"]);
    await setField(1, "year");
    expect(opsOf(1)).toEqual(["eq", "lt", "gt", "between"]);
    await setField(1, "added");
    expect(opsOf(1)).toEqual(["inLastDays", "notInLastDays"]);
    await setField(1, "lastPlayed");
    expect(opsOf(1)).toEqual(["inLastDays", "notInLastDays", "never"]);
    await setField(1, "liked");
    expect(opsOf(1)).toEqual(["is"]);
    await setField(1, "library");
    expect(opsOf(1)).toEqual(["is", "isNot"]);
  });

  it("suggests library names for an is rule on a name field", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.musicSearch.mockResolvedValue({
      albums: [],
      artists: [],
      tracks: [],
      playlists: [],
      genres: [{ id: "g1", libraryId: "m1", name: "Jazz", albumCount: 1, trackCount: 1 }],
    });
    open();
    await setOp(1, "is");
    await type("Rule 1 value", "ja");
    await vi.advanceTimersByTimeAsync(260);
    expect(h.musicSearch).toHaveBeenCalledWith("ja", 8);
    await waitFor(() =>
      expect(document.querySelector("datalist option")).toHaveAttribute("value", "Jazz"),
    );
  });
});

describe("rule rows", () => {
  it("adds and removes rules, between 1 and 20", async () => {
    open();
    expect(screen.getByRole("button", { name: "Remove rule 1" })).toBeDisabled();
    await fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    expect(screen.getByLabelText("Rule 2 field")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Remove rule 1" }));
    expect(screen.queryByLabelText("Rule 2 field")).toBeNull();
    for (let i = 0; i < 25; i++)
      await fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    expect(screen.getByLabelText("Rule 20 field")).toBeInTheDocument();
    expect(screen.queryByLabelText("Rule 21 field")).toBeNull();
    expect(screen.getByRole("button", { name: "Add rule" })).toBeDisabled();
  });

  it("day presets fill the days", async () => {
    open();
    await setField(1, "added");
    await fireEvent.click(screen.getByRole("button", { name: "90 days" }));
    expect(screen.getByLabelText("Rule 1 days")).toHaveValue(90);
    expect(screen.getByRole("button", { name: "90 days" })).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(screen.getByRole("button", { name: "7 days" }));
    expect(screen.getByLabelText("Rule 1 days")).toHaveValue(7);
  });
});

describe("validation", () => {
  it("blocks saving with an empty name and an empty rule, and says why", async () => {
    open();
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(screen.getByText("Give the playlist a name.")).toBeInTheDocument();
    expect(screen.getByText("Enter a value.")).toBeInTheDocument();
    expect(h.createSmartPlaylist).not.toHaveBeenCalled();
  });

  it("explains a min that is larger than the max", async () => {
    open();
    await type("Playlist name", "Mix");
    await setField(1, "year");
    await setOp(1, "between");
    await type("Rule 1 minimum", "2000");
    await type("Rule 1 maximum", "1990");
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(screen.getByText(/first number can't be bigger than the second/)).toBeInTheDocument();
    expect(h.createSmartPlaylist).not.toHaveBeenCalled();
    await type("Rule 1 maximum", "2005");
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(h.createSmartPlaylist).toHaveBeenCalled());
  });

  it("rejects days outside 1 to 3650 and a limit outside 1 to 500", async () => {
    open();
    await type("Playlist name", "Mix");
    await setField(1, "added");
    await type("Rule 1 days", "4000");
    await type("Limit (songs, up to 500)", "900");
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(screen.getByText(/1 to 3650/)).toBeInTheDocument();
    expect(screen.getByText(/Limit must be a whole number from 1 to 500/)).toBeInTheDocument();
    expect(h.createSmartPlaylist).not.toHaveBeenCalled();
  });
});

describe("live preview", () => {
  it("makes one call, 400 ms after the last of several quick edits", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    open();
    expect(screen.getByText("Finish the rules to see a preview.")).toBeInTheDocument();
    await type("Rule 1 value", "R");
    await vi.advanceTimersByTimeAsync(200);
    await type("Rule 1 value", "Ro");
    await vi.advanceTimersByTimeAsync(200);
    await type("Rule 1 value", "Roc");
    await vi.advanceTimersByTimeAsync(399);
    expect(h.previewSmartPlaylist).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.previewSmartPlaylist).toHaveBeenCalledTimes(1);
    expect(h.previewSmartPlaylist.mock.calls[0]?.[0]).toEqual({
      match: "all",
      rules: [{ field: "genre", op: "contains", value: "Roc" }],
      sort: { field: "added", order: "desc" },
      limit: 100,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.previewSmartPlaylist).toHaveBeenCalledTimes(1);
  });

  it("shows the total and the first tracks", async () => {
    open();
    await type("Rule 1 value", "Rock");
    expect(await screen.findByText("42 songs match", {}, { timeout: 2000 })).toBeInTheDocument();
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("Beta")).toBeInTheDocument();
  });

  it("does not call the server for rules that are not valid yet", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    open();
    await setField(1, "year");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.previewSmartPlaylist).not.toHaveBeenCalled();
  });

  it("shows the server's error in plain words", async () => {
    h.previewSmartPlaylist.mockRejectedValue(
      new ApiError({
        kind: "http",
        status: 400,
        code: "invalid_rules",
        message: "That library isn't available to you.",
      }),
    );
    open();
    await type("Rule 1 value", "Rock");
    expect(
      await screen.findByText("That library isn't available to you.", {}, { timeout: 2000 }),
    ).toBeInTheDocument();
  });
});

describe("templates", () => {
  it("each template fills the editor and keeps the typed name", async () => {
    open();
    await type("Playlist name", "My mix");
    await fireEvent.click(screen.getByRole("button", { name: "Forgotten favourites" }));
    expect(screen.getByLabelText("Playlist name")).toHaveValue("My mix");
    expect(screen.getByLabelText("Rule 1 field")).toHaveValue("plays");
    expect(screen.getByLabelText("Rule 1 operator")).toHaveValue("gt");
    expect(screen.getByLabelText("Rule 1 value")).toHaveValue(4);
    expect(screen.getByLabelText("Rule 2 field")).toHaveValue("lastPlayed");
    expect(screen.getByLabelText("Rule 2 operator")).toHaveValue("notInLastDays");
    expect(screen.getByLabelText("Rule 2 days")).toHaveValue(180);
    expect(screen.getByLabelText("Sort by")).toHaveValue("plays");

    await fireEvent.click(screen.getByRole("button", { name: "Never played" }));
    expect(screen.getByLabelText("Rule 1 field")).toHaveValue("lastPlayed");
    expect(screen.getByLabelText("Rule 1 operator")).toHaveValue("never");
    expect(screen.queryByLabelText("Rule 2 field")).toBeNull();

    await fireEvent.click(screen.getByRole("button", { name: "Added this month" }));
    expect(screen.getByLabelText("Rule 1 days")).toHaveValue(30);

    await fireEvent.click(screen.getByRole("button", { name: "Most played" }));
    expect(screen.getByLabelText("Rule 1 field")).toHaveValue("plays");

    await fireEvent.click(screen.getByRole("button", { name: "Liked in a genre" }));
    expect(screen.getByRole("switch", { name: "Rule 1 liked" })).toBeChecked();
    expect(screen.getByLabelText("Rule 2 field")).toHaveValue("genre");
    expect(screen.getByLabelText("Rule 2 operator")).toHaveValue("is");
    expect(screen.getByLabelText("Rule 2 value")).toHaveValue("");
  });

  it("are not offered when editing", () => {
    open({ playlist: { id: "sp1", name: "Mix", rules: RULES } });
    expect(screen.queryByRole("group", { name: "Starter templates" })).toBeNull();
  });
});

const RULES = {
  match: "any" as const,
  rules: [
    { field: "genre" as const, op: "is" as const, value: "Jazz" },
    { field: "plays" as const, op: "gt" as const, value: 2 },
  ],
  sort: { field: "plays" as const, order: "asc" as const },
  limit: 60,
};

describe("saving", () => {
  it("creates with the name and the built rules, then closes, toasts and reports", async () => {
    const onsaved = vi.fn();
    render(SmartPlaylistSheet, { props: { open: true, onsaved } });
    await type("Playlist name", "  Rock mix ");
    await setField(1, "genre");
    await type("Rule 1 value", "Rock");
    await fireEvent.click(screen.getByRole("radio", { name: "Any rule" }));
    await fireEvent.change(screen.getByLabelText("Sort by"), { target: { value: "title" } });
    await type("Limit (songs, up to 500)", "25");
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(h.createSmartPlaylist).toHaveBeenCalledTimes(1));
    expect(h.createSmartPlaylist).toHaveBeenCalledWith("Rock mix", {
      match: "any",
      rules: [{ field: "genre", op: "contains", value: "Rock" }],
      sort: { field: "title", order: "desc" },
      limit: 25,
    });
  });

  it("updates with {name, rules} when editing, pre-filled from the playlist", async () => {
    const onsaved = vi.fn();
    render(SmartPlaylistSheet, {
      props: { open: true, playlist: { id: "sp1", name: "Mix", rules: RULES }, onsaved },
    });
    expect(screen.getByLabelText("Playlist name")).toHaveValue("Mix");
    expect(screen.getByRole("radio", { name: "Any rule" })).toBeChecked();
    expect(screen.getByLabelText("Rule 1 value")).toHaveValue("Jazz");
    expect(screen.getByLabelText("Rule 2 value")).toHaveValue(2);
    expect(screen.getByLabelText("Sort by")).toHaveValue("plays");
    expect(screen.getByLabelText("Order")).toHaveValue("asc");
    expect(screen.getByLabelText("Limit (songs, up to 500)")).toHaveValue(60);
    await type("Playlist name", "Mix 2");
    await type("Rule 2 value", "5");
    await fireEvent.click(screen.getByRole("button", { name: "Save rules" }));
    await waitFor(() => expect(h.updatePlaylist).toHaveBeenCalledTimes(1));
    expect(h.updatePlaylist).toHaveBeenCalledWith("sp1", {
      name: "Mix 2",
      rules: {
        match: "any",
        rules: [
          { field: "genre", op: "is", value: "Jazz" },
          { field: "plays", op: "gt", value: 5 },
        ],
        sort: { field: "plays", order: "asc" },
        limit: 60,
      },
    });
    expect(h.createSmartPlaylist).not.toHaveBeenCalled();
    await waitFor(() => expect(onsaved).toHaveBeenCalledWith(summary));
    expect(toast.items[0]?.text).toBe("Saved Mix 2");
  });

  it("toasts and reports a created playlist", async () => {
    const onsaved = vi.fn();
    render(SmartPlaylistSheet, { props: { open: true, onsaved } });
    await type("Playlist name", "Fresh");
    await fireEvent.click(screen.getByRole("button", { name: "Never played" }));
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onsaved).toHaveBeenCalled());
    expect(h.createSmartPlaylist).toHaveBeenCalledWith("Fresh", {
      match: "all",
      rules: [{ field: "lastPlayed", op: "never" }],
      sort: { field: "added", order: "desc" },
      limit: 100,
    });
    expect(toast.items[0]?.text).toBe("Created Fresh");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows the server's error and stays open when saving fails", async () => {
    h.createSmartPlaylist.mockRejectedValue(
      new ApiError({ kind: "http", status: 409, code: "name_taken", message: "name_taken" }),
    );
    open();
    await type("Playlist name", "Fresh");
    await fireEvent.click(screen.getByRole("button", { name: "Never played" }));
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(
      await screen.findByText("You already have a playlist with that name."),
    ).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    h.createSmartPlaylist.mockRejectedValue(
      new ApiError({
        kind: "http",
        status: 400,
        code: "invalid_rules",
        message: "Rules can't match that.",
      }),
    );
    await fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(await screen.findByText("Rules can't match that.")).toBeInTheDocument();
  });
});
