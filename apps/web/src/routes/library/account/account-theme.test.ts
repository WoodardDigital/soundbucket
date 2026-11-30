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
import { theme } from "$lib/theme.svelte";
import Account from "./+page.svelte";

afterEach(cleanup);

beforeEach(() => {
  h.updatePreferences.mockReset();
  theme.adopt({ theme: "modern", scheme: "system" });
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = {
    id: "u",
    username: "ben",
    displayName: "Ben",
    isAdmin: false,
    totpEnabled: false,
    libraries: [],
    preferences: {},
  } as never;
  render(Account);
});

describe("Theme card", () => {
  it("shows the saved look and offers the scheme only for Classic", () => {
    expect(screen.getByRole("radio", { name: /Modern theme/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Classic theme/ })).not.toBeChecked();
    expect(screen.queryByRole("group", { name: "Classic: light or dark" })).toBeNull();
  });

  it("saves Classic, applies it at once, then saves the scheme", async () => {
    h.updatePreferences.mockResolvedValue({ preferences: { theme: "classic" } });
    await fireEvent.click(screen.getByRole("radio", { name: /Classic theme/ }));
    expect(h.updatePreferences).toHaveBeenCalledWith({ theme: "classic" });
    expect(theme.theme).toBe("classic");
    await waitFor(() => expect(session.prefs.theme).toBe("classic"));

    const scheme = within(screen.getByRole("group", { name: "Classic: light or dark" }));
    expect(scheme.getByRole("radio", { name: "Match device" })).toBeChecked();
    h.updatePreferences.mockResolvedValue({
      preferences: { theme: "classic", classicScheme: "dark" },
    });
    await fireEvent.click(scheme.getByRole("radio", { name: "Dark" }));
    expect(h.updatePreferences).toHaveBeenLastCalledWith({ classicScheme: "dark" });
    expect(theme.scheme).toBe("dark");
    await waitFor(() => expect(session.prefs.classicScheme).toBe("dark"));
  });

  it("goes back to the saved look when the save fails", async () => {
    h.updatePreferences.mockRejectedValue(
      new ApiError({ kind: "http", status: 400, code: "invalid_request" }),
    );
    await fireEvent.click(screen.getByRole("radio", { name: /Classic theme/ }));
    await waitFor(() => expect(screen.getByRole("radio", { name: /Modern theme/ })).toBeChecked());
    expect(theme.theme).toBe("modern");
    expect(session.prefs.theme).toBeUndefined();
  });

  it("cannot change the theme while offline", async () => {
    session.onlineFlag = false;
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: /Classic theme/ })).toBeDisabled(),
    );
  });
});
