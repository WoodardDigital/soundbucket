import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
const h = vi.hoisted(() => ({ updatePreferences: vi.fn(), me: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { sessions: vi.fn(async () => ({ sessions: [] })), ...h },
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import Account from "./+page.svelte";

afterEach(cleanup);

const lib = (id: string, name: string, kind: string) => ({
  id,
  name,
  kind,
  role: "library_admin",
  canDownload: true,
});
const base = {
  id: "u",
  username: "ben",
  displayName: "Ben",
  isAdmin: true,
  totpEnabled: false,
  mfaSetupRequired: false,
  preferences: {},
};

beforeEach(() => {
  vi.clearAllMocks();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = {
    ...base,
    libraries: [lib("b1", "Books", "book"), lib("s1", "Messages", "sermon")],
    hiddenLibraries: [lib("m1", "Tunes", "music")],
  } as never;
});

describe("Account > Libraries shown", () => {
  it("lists visible and hidden libraries with a switch each, and says what hiding does", () => {
    render(Account);
    expect(screen.getByRole("heading", { name: "Libraries shown" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Books" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Messages" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Tunes" })).not.toBeChecked();
    expect(screen.getByText(/only affects this account/)).toBeInTheDocument();
  });

  it("sends the whole hidden list, then refreshes the session so the section goes", async () => {
    h.updatePreferences.mockResolvedValue({ preferences: { hiddenLibraries: ["m1", "s1"] } });
    h.me.mockResolvedValue({
      ...base,
      libraries: [lib("b1", "Books", "book")],
      hiddenLibraries: [lib("m1", "Tunes", "music"), lib("s1", "Messages", "sermon")],
      preferences: { hiddenLibraries: ["m1", "s1"] },
    });
    render(Account);
    expect(session.hasSermons).toBe(true);
    await fireEvent.click(screen.getByRole("switch", { name: "Messages" }));
    expect(h.updatePreferences).toHaveBeenCalledWith({ hiddenLibraries: ["m1", "s1"] });
    await waitFor(() => expect(session.hasSermons).toBe(false));
    expect(screen.getByRole("switch", { name: "Messages" })).not.toBeChecked();
  });

  it("turning a hidden library back on drops it from the list", async () => {
    h.updatePreferences.mockResolvedValue({ preferences: {} });
    h.me.mockResolvedValue({
      ...base,
      libraries: [lib("b1", "Books", "book"), lib("m1", "Tunes", "music")],
      hiddenLibraries: [],
    });
    render(Account);
    await fireEvent.click(screen.getByRole("switch", { name: "Tunes" }));
    expect(h.updatePreferences).toHaveBeenCalledWith({ hiddenLibraries: [] });
    await waitFor(() => expect(session.musicLibraries).toHaveLength(1));
  });

  it("puts the switch back and shows the error when the save fails", async () => {
    h.updatePreferences.mockRejectedValue(
      new ApiError({ kind: "http", status: 500, code: "internal" }),
    );
    render(Account);
    const sw = screen.getByRole("switch", { name: "Books" });
    await fireEvent.click(sw);
    await waitFor(() => expect(sw).toBeChecked());
    expect(h.me).not.toHaveBeenCalled();
    expect(session.bookLibraries).toHaveLength(1);
  });

  it("keeps hidden libraries reachable for management screens", () => {
    render(Account);
    expect(session.reachableLibraries.map((l) => l.id).sort()).toEqual(["b1", "m1", "s1"]);
    expect(session.uploadLibraries.map((l) => l.id)).toContain("m1");
  });

  it("serialises saves: a second toggle during a save is not sent, and the next one keeps the first", async () => {
    let release: (v: unknown) => void = () => {};
    h.updatePreferences.mockImplementationOnce(
      () =>
        new Promise((r) => {
          release = r;
        }),
    );
    h.me.mockImplementation(async () => session.me);
    render(Account);
    await fireEvent.click(screen.getByRole("switch", { name: "Messages" }));
    expect(screen.getByRole("switch", { name: "Books" })).toBeDisabled();
    await fireEvent.click(screen.getByRole("switch", { name: "Books" }));
    expect(h.updatePreferences).toHaveBeenCalledTimes(1);
    release({ preferences: { hiddenLibraries: ["m1", "s1"] } });
    await waitFor(() => expect(screen.getByRole("switch", { name: "Books" })).not.toBeDisabled());
    h.updatePreferences.mockResolvedValueOnce({
      preferences: { hiddenLibraries: ["m1", "s1", "b1"] },
    });
    await fireEvent.click(screen.getByRole("switch", { name: "Books" }));
    expect(h.updatePreferences).toHaveBeenLastCalledWith({ hiddenLibraries: ["s1", "m1", "b1"] });
  });

  it("applies the saved list even when the /api/me refresh fails", async () => {
    h.updatePreferences
      .mockResolvedValueOnce({ preferences: { hiddenLibraries: ["m1", "s1"] } })
      .mockResolvedValueOnce({ preferences: { hiddenLibraries: ["m1", "s1", "b1"] } });
    h.me.mockRejectedValue(new Error("offline"));
    render(Account);
    await fireEvent.click(screen.getByRole("switch", { name: "Messages" }));
    await waitFor(() => expect(session.hasSermons).toBe(false));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Books" })).not.toBeDisabled());
    await fireEvent.click(screen.getByRole("switch", { name: "Books" }));
    expect(h.updatePreferences).toHaveBeenLastCalledWith({ hiddenLibraries: ["s1", "m1", "b1"] });
  });
});
