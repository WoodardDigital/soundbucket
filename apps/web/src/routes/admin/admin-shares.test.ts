import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/player/engine.svelte", () => ({ player: { unload: vi.fn() } }));
vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  const fns = [
    "requestsConfig",
    "adminUsers",
    "adminInvites",
    "adminLibraries",
    "adminGrants",
    "libraries",
    "storageSummary",
    "adminUsage",
    "adminUploads",
    "adminShares",
  ];
  return { ...real, api: Object.fromEntries(fns.map((f) => [f, vi.fn()])) };
});

import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { requestsStore } from "$lib/requests/store.svelte";
import { sharesStore } from "$lib/shares/store.svelte";
import Admin from "./+page.svelte";

const a = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
afterEach(cleanup);

beforeEach(() => {
  for (const f of Object.values(a)) f.mockReset();
  requestsStore.reset();
  sharesStore.reset();
  session.me = {
    id: "root",
    username: "root",
    displayName: "Root",
    isAdmin: true,
    libraries: [],
  } as never;
  a.requestsConfig.mockResolvedValue({
    enabled: false,
    canRequest: false,
    mode: "off",
    remainingToday: null,
    maxOpen: 0,
  });
  a.adminUsers.mockResolvedValue({ users: [] });
  a.adminLibraries.mockResolvedValue({ libraries: [] });
  a.adminInvites.mockResolvedValue({ invites: [] });
  a.adminGrants.mockResolvedValue({ grants: [] });
  a.adminShares.mockResolvedValue({ shares: [], nextCursor: null });
});

describe("Admin: Shares tab", () => {
  it("is not there while sharing is off", async () => {
    render(Admin);
    await screen.findByRole("tab", { name: "Users" });
    expect(screen.queryByRole("tab", { name: "Shares" })).toBeNull();
  });

  it("shows the shared clips of everyone when sharing is on", async () => {
    sharesStore.limits = {
      enabled: true,
      minMs: 5000,
      maxMusicMs: 60_000,
      maxSpokenMs: 300_000,
      ttlDays: 30,
      maxActive: 100,
      maxPlaylistTracks: 200,
    };
    render(Admin);
    await fireEvent.click(await screen.findByRole("tab", { name: "Shares" }));
    expect(await screen.findByRole("heading", { name: "Shared clips" })).toBeInTheDocument();
    expect(a.adminShares).toHaveBeenCalled();
  });
});
