import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/player/engine.svelte", () => ({ player: { unload: vi.fn() } }));
vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  const fns = [
    "adminUsers",
    "adminUpdateUser",
    "adminInvites",
    "adminCreateInvite",
    "adminRevokeInvite",
    "adminLibraries",
    "adminGrants",
    "adminSetGrant",
    "adminRemoveGrant",
    "adminUploads",
    "adminAbortUpload",
    "adminDeleteLibrary",
    "libraries",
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
  maxLibraries: 2,
  maxStorageBytes: 10_000_000_000,
  usedBytes: 3_200_000_000,
  ownedLibraries: 1,
  ...over,
});
const libs = [
  { id: "l1", name: "Classics", kind: "book", prefix: "books/classics/", owner: null },
  {
    id: "l2",
    name: "Ben's jazz",
    kind: "music",
    prefix: "users/ben/l2/",
    owner: { id: "ben", username: "ben" },
  },
];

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
  a.adminLibraries.mockResolvedValue({ libraries: libs });
  a.adminInvites.mockResolvedValue({ invites: [] });
  a.adminGrants.mockResolvedValue({ grants: [] });
  a.libraries.mockResolvedValue({ libraries: [] });
  a.adminUploads.mockResolvedValue({
    readOnly: false,
    enabled: true,
    lifecycle: "none",
    uploads: [],
  });
});

describe("Admin invite form", () => {
  async function openInvites() {
    render(Admin);
    await fireEvent.click(await screen.findByRole("tab", { name: "Invites" }));
  }

  it("offers Listener, can upload between Listener and Library admin", async () => {
    await openInvites();
    const select = screen.getByLabelText(/Classics/) as HTMLSelectElement;
    expect([...select.options].map((o) => o.text)).toEqual([
      "No access",
      "Listener",
      "Listener, can upload",
      "Library admin",
    ]);
    // a library admin cannot be granted upload on a podcast: not offered; music libraries are
    const jazz = screen.getByLabelText(/jazz/) as HTMLSelectElement;
    expect([...jazz.options].map((o) => o.text)).toContain("Listener, can upload");
  });

  it("has the two quota fields with helper text and sends them with canUpload", async () => {
    a.adminCreateInvite.mockResolvedValue({ id: "i", code: "tok", expiresAt: 1 });
    await openInvites();
    expect((screen.getByLabelText("Libraries they can create") as HTMLInputElement).value).toBe(
      "0",
    );
    expect((screen.getByLabelText("Storage allowance") as HTMLInputElement).value).toBe("0");
    expect(
      screen.getByText("0 means none. You can change this later on the user."),
    ).toBeInTheDocument();
    await fireEvent.change(screen.getByLabelText(/Classics/), {
      target: { value: "listener_upload" },
    });
    await fireEvent.input(screen.getByLabelText("Libraries they can create"), {
      target: { value: "2" },
    });
    await fireEvent.input(screen.getByLabelText("Storage allowance"), { target: { value: "10" } });
    await fireEvent.click(screen.getByRole("button", { name: "Create invite link" }));
    await waitFor(() =>
      expect(a.adminCreateInvite).toHaveBeenCalledWith({
        expiresInHours: 168,
        grants: [{ libraryId: "l1", role: "listener", canDownload: true, canUpload: true }],
        maxLibraries: 2,
        maxStorageBytes: 10_000_000_000,
      }),
    );
  });

  it("converts MB and blocks invalid numbers inline", async () => {
    a.adminCreateInvite.mockResolvedValue({ id: "i", code: "tok", expiresAt: 1 });
    await openInvites();
    await fireEvent.change(screen.getByLabelText(/Classics/), { target: { value: "listener" } });
    await fireEvent.input(screen.getByLabelText("Libraries they can create"), {
      target: { value: "51" },
    });
    expect(screen.getByText("Enter a whole number from 0 to 50.")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Create invite link" }));
    expect(a.adminCreateInvite).not.toHaveBeenCalled();
    await fireEvent.input(screen.getByLabelText("Libraries they can create"), {
      target: { value: "1" },
    });
    await fireEvent.input(screen.getByLabelText("Storage allowance"), { target: { value: "abc" } });
    expect(screen.getByText("Enter a size, for example 10.")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Create invite link" }));
    expect(a.adminCreateInvite).not.toHaveBeenCalled();
    await fireEvent.input(screen.getByLabelText("Storage allowance"), { target: { value: "500" } });
    await fireEvent.change(screen.getByLabelText("Storage unit"), { target: { value: "MB" } });
    await fireEvent.click(screen.getByRole("button", { name: "Create invite link" }));
    await waitFor(() =>
      expect(a.adminCreateInvite).toHaveBeenCalledWith(
        expect.objectContaining({ maxLibraries: 1, maxStorageBytes: 500_000_000 }),
      ),
    );
  });

  it("summarises pending invites with upload rights and allowances", async () => {
    a.adminInvites.mockResolvedValue({
      invites: [
        {
          id: "i1",
          status: "ok",
          expiresAt: Date.now() + 86_400_000 * 3,
          makeAdmin: false,
          grants: [{ libraryId: "l1", role: "listener", canDownload: true, canUpload: true }],
          maxLibraries: 2,
          maxStorageBytes: 10_000_000_000,
        },
        {
          id: "i2",
          status: "ok",
          expiresAt: Date.now() + 86_400_000 * 3,
          makeAdmin: false,
          grants: [{ libraryId: "l1", role: "listener", canDownload: true }],
        },
      ],
    });
    await openInvites();
    expect(
      screen.getByText("Classics: listener, can upload to Classics, 2 libraries, 10 GB"),
    ).toBeInTheDocument();
    expect(screen.getByText("Classics: listener")).toBeInTheDocument();
  });
});

describe("Admin user detail", () => {
  async function openBen() {
    render(Admin);
    await fireEvent.click(await screen.findByRole("button", { name: "Open BEN" }));
  }

  it("pre-fills the allowance, saves it and shows usage", async () => {
    a.adminUpdateUser.mockResolvedValue({
      user: user("ben", { maxLibraries: 3, maxStorageBytes: 20_000_000_000 }),
    });
    await openBen();
    expect(screen.getByText("Uploads and storage")).toBeInTheDocument();
    expect((screen.getByLabelText("Libraries they can create") as HTMLInputElement).value).toBe(
      "2",
    );
    expect((screen.getByLabelText("Storage allowance") as HTMLInputElement).value).toBe("10");
    expect((screen.getByLabelText("Storage unit") as HTMLSelectElement).value).toBe("GB");
    expect(screen.getByText("3.2 GB used · owns 1 library")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Storage used" })).toHaveAttribute(
      "aria-valuenow",
      "32",
    );
    await fireEvent.input(screen.getByLabelText("Libraries they can create"), {
      target: { value: "3" },
    });
    await fireEvent.input(screen.getByLabelText("Storage allowance"), { target: { value: "20" } });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(a.adminUpdateUser).toHaveBeenCalledWith("ben", {
        maxLibraries: 3,
        maxStorageBytes: 20_000_000_000,
      }),
    );
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
  });

  it("shows save errors and blocks bad numbers", async () => {
    a.adminUpdateUser.mockRejectedValue(
      new ApiError({ kind: "http", status: 400, code: "invalid_request", message: "Too big" }),
    );
    await openBen();
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Too big")).toBeInTheDocument();
    await fireEvent.input(screen.getByLabelText("Libraries they can create"), {
      target: { value: "-1" },
    });
    a.adminUpdateUser.mockClear();
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Check the numbers");
    expect(a.adminUpdateUser).not.toHaveBeenCalled();
  });

  it("says admins have no limits and hides the fields", async () => {
    render(Admin);
    await fireEvent.click(await screen.findByRole("button", { name: "Open ROOT" }));
    expect(screen.getByText("Admins have no limits.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Storage allowance")).toBeNull();
  });

  it("has a Can upload switch on listener grants and copy on library admin grants", async () => {
    a.adminGrants.mockImplementation(async (id: string) => ({
      grants:
        id === "l1"
          ? [
              {
                libraryId: "l1",
                userId: "ben",
                role: "listener",
                canDownload: true,
                canUpload: false,
              },
            ]
          : [{ libraryId: "l2", userId: "ben", role: "library_admin", canDownload: true }],
    }));
    a.adminSetGrant.mockResolvedValue({
      grant: {
        libraryId: "l1",
        userId: "ben",
        role: "listener",
        canDownload: true,
        canUpload: true,
      },
    });
    await openBen();
    const sw = screen.getByRole("switch", { name: "Can upload to Classics" });
    expect(sw).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByRole("switch", { name: /jazz/ })).toBeNull();
    expect(
      screen.getByText("Library admins can upload (needs storage allowance)."),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Library admins can upload \(needs storage allowance\) and manage that library/,
      ),
    ).toBeInTheDocument();
    await fireEvent.click(sw);
    await waitFor(() =>
      expect(a.adminSetGrant).toHaveBeenCalledWith("l1", "ben", "listener", true, true),
    );
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Can upload to Classics" })).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
  });

  it("switching from library admin to listener sends canUpload false", async () => {
    a.adminGrants.mockImplementation(async (id: string) => ({
      grants:
        id === "l1"
          ? [{ libraryId: "l1", userId: "ben", role: "library_admin", canDownload: true }]
          : [],
    }));
    a.adminSetGrant.mockResolvedValue({
      grant: {
        libraryId: "l1",
        userId: "ben",
        role: "listener",
        canDownload: true,
        canUpload: false,
      },
    });
    await openBen();
    await fireEvent.click(screen.getAllByRole("button", { name: "Listener" })[0] as HTMLElement);
    await waitFor(() =>
      expect(a.adminSetGrant).toHaveBeenCalledWith("l1", "ben", "listener", true, false),
    );
  });
});
