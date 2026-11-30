import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/player/engine.svelte", () => ({ player: { unload: vi.fn() } }));
vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  const fns = [
    "adminUsers",
    "adminUpdateUser",
    "adminResetPassword",
    "adminRevokeSessions",
    "adminInvites",
    "adminCreateInvite",
    "adminRevokeInvite",
    "adminUsage",
    "adminLibraries",
    "adminUpdateLibrary",
    "adminGrants",
    "adminSetGrant",
    "adminRemoveGrant",
    "scanLibrary",
    "libraries",
    "createLibrary",
    "adminUploads",
    "adminAbortUpload",
    "adminDeleteLibrary",
    "storageSummary",
  ];
  const empty = async () => ({ libraries: [], allowance: null });
  return {
    ...real,
    api: Object.fromEntries(fns.map((f) => [f, f === "storageSummary" ? vi.fn(empty) : vi.fn()])),
  };
});

import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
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
  ...over,
});

beforeEach(() => {
  for (const f of Object.values(a)) f.mockReset();
  session.me = {
    id: "root",
    username: "root",
    displayName: "Root",
    isAdmin: true,
    libraries: [],
  } as never;
  a.adminUsers.mockResolvedValue({ users: [user("root", { isAdmin: true }), user("ben")] });
  a.adminLibraries.mockResolvedValue({
    libraries: [{ id: "l1", name: "Classics", kind: "book", prefix: "books/classics/" }],
  });
  a.adminInvites.mockResolvedValue({ invites: [] });
  a.adminUsage.mockResolvedValue({
    generatedAt: 1_700_000_000_000,
    overall: {
      today: 5_000_000,
      last7d: 2_000_000,
      last30d: 3_000_000,
      allTime: 4_000_000,
      bySource: { stream_proxied: 0, download: 0, podcast_proxy: 0, stream_estimated: 0 },
    },
    daily: [{ day: "2026-11-12", bytes: 5_000_000 }],
    users: [],
  });
  a.adminGrants.mockResolvedValue({ grants: [] });
  a.libraries.mockResolvedValue({
    libraries: [{ id: "l1", itemCount: 12, lastScan: { at: 1_700_000_000_000, status: "ok" } }],
  });
});

describe("Admin", () => {
  it("refuses non-admins without calling the API", async () => {
    session.me = { username: "x", isAdmin: false, libraries: [] } as never;
    render(Admin);
    expect(await screen.findByText("Only admins can open this area.")).toBeInTheDocument();
    expect(a.adminUsers).not.toHaveBeenCalled();
    expect(a.adminLibraries).not.toHaveBeenCalled();
  });

  it("is titled Admin, with the users and the Libraries section below them", async () => {
    render(Admin);
    expect(screen.getByRole("heading", { level: 1, name: "Admin" })).toBeInTheDocument();
    expect(await screen.findByRole("tab", { name: "Users" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("heading", { name: "Libraries" })).toBeInTheDocument();
    expect(await screen.findByText("books/classics/")).toBeInTheDocument();
  });

  it("has a Bandwidth tab that loads the report only when opened", async () => {
    render(Admin);
    await fireEvent.click(await screen.findByRole("tab", { name: "Bandwidth" }));
    expect(await screen.findByRole("list", { name: "Bandwidth totals" })).toBeInTheDocument();
    expect(screen.getByText("5 MB")).toBeInTheDocument();
    expect(a.adminUsage).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("heading", { name: "Libraries" })).toBeNull();
  });

  it("does not fetch the bandwidth report for the Users tab", async () => {
    render(Admin);
    await screen.findByRole("tab", { name: "Users" });
    expect(a.adminUsage).not.toHaveBeenCalled();
  });

  it("has no Libraries section on the Invites tab or in a user's detail", async () => {
    render(Admin);
    await fireEvent.click(await screen.findByRole("tab", { name: "Invites" }));
    expect(screen.queryByRole("heading", { name: "Libraries" })).toBeNull();
    await fireEvent.click(screen.getByRole("tab", { name: "Users" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Open BEN" }));
    expect(screen.queryByRole("heading", { name: "Libraries" })).toBeNull();
  });

  it("lists users with badges and sets a grant", async () => {
    a.adminSetGrant.mockResolvedValue({
      grant: { libraryId: "l1", userId: "ben", role: "listener", canDownload: true },
    });
    render(Admin);
    await fireEvent.click(await screen.findByRole("button", { name: "Open BEN" }));
    await fireEvent.click(screen.getByRole("button", { name: "Listener" }));
    await waitFor(() =>
      expect(a.adminSetGrant).toHaveBeenCalledWith("l1", "ben", "listener", true, false),
    );
    expect(screen.getByRole("button", { name: "Listener" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("shows the private label as the main line with @username under it", async () => {
    a.adminUsers.mockResolvedValue({
      users: [
        user("root", { isAdmin: true }),
        user("xx_dragon42_xx", { adminLabel: "Uncle Dave", displayName: null }),
      ],
    });
    render(Admin);
    const row = await screen.findByRole("button", { name: "Open Uncle Dave (xx_dragon42_xx)" });
    expect(row).toHaveTextContent("Uncle Dave");
    expect(row).toHaveTextContent("@xx_dragon42_xx");
    // unlabelled users look as before, with no @username line
    expect(screen.getByRole("button", { name: "Open ROOT" })).not.toHaveTextContent("@root");
  });

  it("saves and clears the private name with the right PATCH", async () => {
    a.adminUpdateUser.mockImplementation(
      async (id: string, body: { adminLabel?: string | null }) => ({
        user: user(id, { adminLabel: body.adminLabel }),
      }),
    );
    render(Admin);
    await fireEvent.click(await screen.findByRole("button", { name: "Open BEN" }));
    const field = screen.getByLabelText("Name (only admins see this)") as HTMLInputElement;
    expect(field).toHaveAttribute("maxlength", "64");
    await fireEvent.input(field, { target: { value: "  Uncle Dave " } });
    await fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    await waitFor(() =>
      expect(a.adminUpdateUser).toHaveBeenCalledWith("ben", { adminLabel: "Uncle Dave" }),
    );
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Uncle Dave");

    await fireEvent.click(screen.getByRole("button", { name: "Clear name" }));
    await waitFor(() =>
      expect(a.adminUpdateUser).toHaveBeenLastCalledWith("ben", { adminLabel: null }),
    );
    await waitFor(() => expect(field.value).toBe(""));
  });

  it("shows the server's error when saving the private name fails", async () => {
    a.adminUpdateUser.mockRejectedValue(
      new ApiError({ kind: "http", status: 400, code: "invalid_request", message: "bad name" }),
    );
    render(Admin);
    await fireEvent.click(await screen.findByRole("button", { name: "Open BEN" }));
    await fireEvent.input(screen.getByLabelText("Name (only admins see this)"), {
      target: { value: "x" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("bad name");
  });

  it("admins have no per-library grants", async () => {
    render(Admin);
    await fireEvent.click(await screen.findByRole("button", { name: "Open ROOT" }));
    expect(screen.getByText(/no per-library grants/)).toBeInTheDocument();
  });

  it("shows the reset link and surfaces last_admin on disable", async () => {
    a.adminResetPassword.mockResolvedValue({ url: "https://x/reset/abc", expiresAt: 1 });
    a.adminUpdateUser.mockRejectedValue(
      new ApiError({ kind: "http", status: 409, code: "last_admin" }),
    );
    render(Admin);
    await fireEvent.click(await screen.findByRole("button", { name: "Open ROOT" }));
    await fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
    expect(await screen.findByDisplayValue("https://x/reset/abc")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Disable account" }));
    expect(await screen.findByText("That would leave no active admin.")).toBeInTheDocument();
  });

  it("creates an invite, needing at least one library", async () => {
    a.adminCreateInvite.mockResolvedValue({ id: "i", code: "tok", expiresAt: 1 });
    render(Admin);
    await fireEvent.click(await screen.findByRole("tab", { name: "Invites" }));
    await fireEvent.click(screen.getByRole("button", { name: "Create invite link" }));
    expect(screen.getByRole("alert")).toHaveTextContent("at least one library");
    await fireEvent.change(screen.getByLabelText(/Classics/), {
      target: { value: "library_admin" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "30 days" }));
    await fireEvent.click(screen.getByRole("button", { name: "Create invite link" }));
    await waitFor(() =>
      expect(a.adminCreateInvite).toHaveBeenCalledWith({
        expiresInHours: 720,
        grants: [{ libraryId: "l1", role: "library_admin", canDownload: true, canUpload: false }],
        maxLibraries: 0,
        maxStorageBytes: 0,
      }),
    );
    expect(((await screen.findByLabelText(/Invite link/)) as HTMLInputElement).value).toMatch(
      /\/invite\/tok$/,
    );
  });

  it("no longer has a Libraries tab", async () => {
    render(Admin);
    await screen.findByRole("tab", { name: "Invites" });
    expect(screen.queryByRole("tab", { name: "Libraries" })).toBeNull();
  });
});
