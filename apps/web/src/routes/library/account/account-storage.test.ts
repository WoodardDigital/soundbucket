import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  return {
    ...real,
    api: {
      sessions: vi.fn(async () => ({ sessions: [] })),
      createUserLibrary: vi.fn(),
      me: vi.fn(),
    },
  };
});

import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import Account from "./+page.svelte";

afterEach(cleanup);

const uploads = (over = {}) => ({
  available: true,
  unavailableReason: null,
  canCreateLibraries: true,
  createUnavailableReason: null,
  chunkBytes: 1,
  maxFileBytes: 1,
  maxFiles: 1,
  ...over,
});
const show = (quota: unknown, up: unknown = uploads(), extra: Record<string, unknown> = {}) => {
  session.me = {
    id: "u",
    username: "ben",
    displayName: "Ben",
    isAdmin: false,
    totpEnabled: false,
    libraries: [
      { id: "l1", name: "C", kind: "book", role: "listener", canDownload: true, canUpload: true },
    ],
    quota,
    uploads: up,
    ...extra,
  } as never;
  render(Account);
};
const q = (over = {}) => ({
  maxLibraries: 2,
  ownedLibraries: 1,
  maxStorageBytes: 10_000_000_000,
  usedBytes: 3_200_000_000,
  unlimited: false,
  ...over,
});

beforeEach(() => {
  session.onlineFlag = true;
  session.networkFailed = false;
});

describe("Account: Libraries and storage", () => {
  it("shows libraries created, storage and the manage link for a user with an allowance", () => {
    show(q());
    expect(screen.getByRole("heading", { name: "Libraries and storage" })).toBeInTheDocument();
    expect(screen.getByText("1 of 2 created")).toBeInTheDocument();
    expect(screen.getByText("3.2 GB of 10 GB used")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Storage used" })).toHaveAttribute(
      "aria-valuenow",
      "32",
    );
    expect(screen.getByRole("link", { name: "Manage uploads" })).toHaveAttribute(
      "href",
      "/library/upload",
    );
    expect(screen.getByRole("button", { name: "New library" })).toBeEnabled();
  });

  it("sits between Two-factor and Active sessions", () => {
    show(q());
    const heads = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    const i = heads.indexOf("Libraries and storage");
    expect(heads[i - 1]).toBe("Two-factor authentication");
    expect(heads[i + 1]).toBe("Active sessions");
  });

  it("explains an over-limit user", () => {
    show(q({ usedBytes: 11_100_000_000 }));
    expect(
      screen.getByText("Over your limit by 1.1 GB. New uploads are blocked until you free space."),
    ).toBeInTheDocument();
  });

  it("is hidden for a listener with zero allowance and zero use", () => {
    show(
      q({ maxLibraries: 0, maxStorageBytes: 0, usedBytes: 0, ownedLibraries: 0 }),
      uploads({ canCreateLibraries: false, createUnavailableReason: "no_allowance" }),
    );
    expect(screen.queryByText("Libraries and storage")).toBeNull();
    expect(screen.queryByRole("link", { name: "Manage uploads" })).toBeNull();
  });

  it("is shown for zero allowance with some use (so it can be freed)", () => {
    show(
      q({ maxLibraries: 0, maxStorageBytes: 0, usedBytes: 500_000_000, ownedLibraries: 0 }),
      uploads({ canCreateLibraries: false, createUnavailableReason: "no_allowance" }),
    );
    expect(screen.getByText("Libraries and storage")).toBeInTheDocument();
    expect(screen.getByText("You can't create libraries yet. Ask an admin.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New library" })).toBeDisabled();
  });

  it("admins see no limit for libraries and storage", () => {
    show(
      q({
        unlimited: true,
        maxLibraries: null,
        maxStorageBytes: null,
        usedBytes: 0,
        ownedLibraries: 0,
      }),
      uploads(),
      { isAdmin: true },
    );
    const card = screen.getByTestId("storage-card");
    expect(within(card).getByText("Libraries").nextElementSibling).toHaveTextContent("No limit");
    expect(within(card).getByText("Storage").nextElementSibling).toHaveTextContent("No limit");
    expect(screen.queryByRole("progressbar", { name: "Storage used" })).toBeNull();
  });

  it("disables New library with a reason at the limit and when read-only", () => {
    show(
      q({ ownedLibraries: 2 }),
      uploads({ canCreateLibraries: false, createUnavailableReason: "limit_reached" }),
    );
    expect(screen.getByRole("button", { name: "New library" })).toBeDisabled();
    expect(
      screen.getByText("You've created all the libraries you're allowed."),
    ).toBeInTheDocument();
    cleanup();
    show(
      q(),
      uploads({
        available: false,
        unavailableReason: "read_only",
        canCreateLibraries: false,
        createUnavailableReason: "read_only",
      }),
    );
    expect(screen.getByText("Turned off: this server's storage is read-only.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Manage uploads" })).toBeNull();
  });

  it("opens the same New library sheet", async () => {
    show(q());
    await fireEvent.click(screen.getByRole("button", { name: "New library" }));
    const dialog = await screen.findByRole("dialog", { name: "New library" });
    expect(within(dialog).getByLabelText("Name")).toBeInTheDocument();
    expect(api.createUserLibrary).not.toHaveBeenCalled();
  });

  it("keeps showing the last-known quota when offline", () => {
    session.onlineFlag = false;
    show(q());
    expect(screen.getByText("3.2 GB of 10 GB used")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New library" })).toBeDisabled();
  });
});
