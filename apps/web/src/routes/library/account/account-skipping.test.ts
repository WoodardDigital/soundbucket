import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
const h = vi.hoisted(() => ({ skipPrefs: vi.fn(), putSkipDefault: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { sessions: vi.fn(async () => ({ sessions: [] })), me: vi.fn(), ...h },
}));

import { session } from "$lib/auth/session.svelte";
import Account from "./+page.svelte";

afterEach(cleanup);

function as(libraries: { id: string; name: string; kind: string }[]) {
  session.onlineFlag = true;
  session.networkFailed = false;
  session.me = {
    id: "u",
    username: "ben",
    displayName: "Ben",
    isAdmin: false,
    totpEnabled: false,
    libraries: libraries.map((l) => ({ ...l, role: "listener", canDownload: true })),
    preferences: {},
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.skipPrefs.mockResolvedValue({
    default: { sponsor: "button", selfpromo: "button", intro: "off", outro: "off" },
    shows: {},
  });
  h.putSkipDefault.mockResolvedValue({});
});

describe("Account > Skipping", () => {
  it("lets a member with a podcast library pick the default for each category", async () => {
    as([{ id: "p1", name: "Pods", kind: "podcast" }]);
    render(Account);
    const outros = await screen.findByRole("group", { name: "Outros" });
    await fireEvent.click(within(outros).getByRole("button", { name: "Show a button" }));
    await waitFor(() => expect(h.putSkipDefault).toHaveBeenCalledWith({ outro: "button" }));
    expect(screen.getByRole("heading", { name: "Skipping" })).toBeInTheDocument();
  });

  it("is hidden for members with no podcast library", () => {
    as([{ id: "b1", name: "Fiction", kind: "book" }]);
    render(Account);
    expect(screen.queryByRole("heading", { name: "Skipping" })).toBeNull();
    expect(h.skipPrefs).not.toHaveBeenCalled();
  });
});
