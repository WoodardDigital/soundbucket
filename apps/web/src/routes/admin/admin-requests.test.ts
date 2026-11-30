import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/player/engine.svelte", () => ({ player: { unload: vi.fn() } }));
vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  const fns = [
    "requestsConfig",
    "adminLidarr",
    "adminUsers",
    "adminUpdateUser",
    "adminInvites",
    "adminCreateInvite",
    "adminLibraries",
    "adminGrants",
    "libraries",
    "storageSummary",
    "adminUsage",
    "adminUploads",
  ];
  return { ...real, api: Object.fromEntries(fns.map((f) => [f, vi.fn()])) };
});

import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { requestsStore } from "$lib/requests/store.svelte";
import { cfg } from "$lib/testing/request-fixtures";
import Admin from "./+page.svelte";

const a = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
afterEach(cleanup);

const user = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  username: id,
  displayName: id.toUpperCase(),
  isAdmin: false,
  disabled: false,
  totpEnabled: false,
  createdAt: 1_700_000_000_000,
  musicRequests: "off",
  musicRequestsPerDay: null,
  ...over,
});

beforeEach(() => {
  for (const f of Object.values(a)) f.mockReset();
  requestsStore.reset();
  session.me = {
    id: "root",
    username: "root",
    displayName: "Root",
    isAdmin: true,
    libraries: [],
  } as never;
  a.requestsConfig.mockResolvedValue(cfg({ canApprove: true }));
  a.adminUsers.mockResolvedValue({ users: [user("root", { isAdmin: true }), user("ben")] });
  a.adminLibraries.mockResolvedValue({
    libraries: [{ id: "l1", name: "Music", kind: "music", prefix: "music/" }],
  });
  a.adminInvites.mockResolvedValue({ invites: [] });
  a.adminGrants.mockResolvedValue({ grants: [] });
  a.adminCreateInvite.mockResolvedValue({ id: "i1", code: "abc", expiresAt: Date.now() + 1e9 });
});

async function openBen() {
  render(Admin);
  await fireEvent.click(await screen.findByRole("button", { name: "Open BEN" }));
}

describe("Per-member album requests setting", () => {
  it("shows Off / Needs approval / Automatic with the current mode pressed", async () => {
    a.adminUsers.mockResolvedValue({
      users: [user("root", { isAdmin: true }), user("ben", { musicRequests: "approval" })],
    });
    await openBen();
    const group = await screen.findByRole("group", { name: "Album requests for BEN" });
    expect(within(group).getByRole("button", { name: "Off" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(within(group).getByRole("button", { name: "Needs approval" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(group).getByRole("button", { name: "Automatic" })).toBeInTheDocument();
  });

  it("saves a new mode at once", async () => {
    a.adminUpdateUser.mockResolvedValue({ user: user("ben", { musicRequests: "auto" }) });
    await openBen();
    await fireEvent.click(await screen.findByRole("button", { name: "Automatic" }));
    expect(a.adminUpdateUser).toHaveBeenCalledWith("ben", { musicRequests: "auto" });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Automatic" })).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );
  });

  it("saves the per-day override, blank meaning the server default", async () => {
    a.adminUpdateUser.mockImplementation(async (_id: string, body: Record<string, unknown>) => ({
      user: user("ben", body),
    }));
    await openBen();
    const field = await screen.findByLabelText(/Requests per day/);
    await fireEvent.input(field, { target: { value: "3" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save daily limit" }));
    expect(a.adminUpdateUser).toHaveBeenLastCalledWith("ben", { musicRequestsPerDay: 3 });
    await fireEvent.input(field, { target: { value: "" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save daily limit" }));
    expect(a.adminUpdateUser).toHaveBeenLastCalledWith("ben", { musicRequestsPerDay: null });
  });

  it("refuses a daily limit that is not a number", async () => {
    await openBen();
    await fireEvent.input(await screen.findByLabelText(/Requests per day/), {
      target: { value: "lots" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Save daily limit" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("a whole number from 0 to 10000");
    expect(a.adminUpdateUser).not.toHaveBeenCalled();
  });

  it("starts the field from the saved override", async () => {
    a.adminUsers.mockResolvedValue({
      users: [user("root", { isAdmin: true }), user("ben", { musicRequestsPerDay: 5 })],
    });
    await openBen();
    expect(await screen.findByLabelText(/Requests per day/)).toHaveValue("5");
  });

  it("says admins can always request, with nothing to set", async () => {
    render(Admin);
    await fireEvent.click(await screen.findByRole("button", { name: "Open ROOT" }));
    expect(await screen.findByText(/Admins can always request albums/)).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /Album requests for/ })).toBeNull();
  });

  it("is hidden when Lidarr is off", async () => {
    a.requestsConfig.mockResolvedValue(cfg({ enabled: false, canRequest: false }));
    await openBen();
    await screen.findByRole("heading", { name: "Library access" });
    expect(screen.queryByRole("heading", { name: "Album requests" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Requests" })).toBeNull();
  });
});

describe("Invite form", () => {
  async function toInvites() {
    render(Admin);
    await fireEvent.click(await screen.findByRole("tab", { name: "Invites" }));
    await waitFor(() => expect(screen.getByLabelText("Album requests")).toBeInTheDocument());
  }
  const grantMusic = () =>
    fireEvent.change(screen.getByLabelText(/Music/), { target: { value: "listener" } });

  it("sends the mode and the daily limit when chosen", async () => {
    await toInvites();
    await grantMusic();
    await fireEvent.change(screen.getByLabelText("Album requests"), {
      target: { value: "approval" },
    });
    await fireEvent.input(screen.getByLabelText(/Requests per day/), { target: { value: "4" } });
    await fireEvent.click(screen.getByRole("button", { name: "Create invite link" }));
    await waitFor(() => expect(a.adminCreateInvite).toHaveBeenCalled());
    expect(a.adminCreateInvite.mock.calls[0]?.[0]).toMatchObject({
      musicRequests: "approval",
      musicRequestsPerDay: 4,
    });
  });

  it("sends nothing about requests when left Off", async () => {
    await toInvites();
    await grantMusic();
    await fireEvent.click(screen.getByRole("button", { name: "Create invite link" }));
    await waitFor(() => expect(a.adminCreateInvite).toHaveBeenCalled());
    const body = a.adminCreateInvite.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(body).not.toHaveProperty("musicRequests");
    expect(body).not.toHaveProperty("musicRequestsPerDay");
  });

  it("has no field when Lidarr is off", async () => {
    a.requestsConfig.mockResolvedValue(cfg({ enabled: false, canRequest: false }));
    render(Admin);
    await fireEvent.click(await screen.findByRole("tab", { name: "Invites" }));
    await screen.findByRole("heading", { name: "New invite" });
    expect(screen.queryByLabelText("Album requests")).toBeNull();
  });
});

describe("Requests tab", () => {
  it("shows the Lidarr status card and a link to the queue", async () => {
    a.adminLidarr.mockResolvedValue({
      configured: true,
      reachable: true,
      version: "2.9.1",
      rootFolderOk: true,
      qualityProfile: { name: "Any", ok: true },
      metadataProfile: { name: null, ok: true },
      lastWebhook: { at: Date.now() - 5 * 60_000, event: "Download" },
      webhookEnabled: true,
      openRequests: 4,
      pendingApproval: 2,
    });
    render(Admin);
    await fireEvent.click(await screen.findByRole("tab", { name: "Requests" }));
    expect(await screen.findByText("Connected · version 2.9.1")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open the request queue" })).toHaveAttribute(
      "href",
      "/admin/requests",
    );
  });
});
