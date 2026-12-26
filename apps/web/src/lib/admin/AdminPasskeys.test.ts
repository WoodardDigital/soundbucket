import type { PasskeyView } from "@soundbucket/api";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminUser } from "$lib/api/client";
import { passkeyApi } from "$lib/api/passkeys";
import AdminPasskeys from "./AdminPasskeys.svelte";

const user = (passkeyCount?: number): AdminUser => ({
  id: "u2",
  username: "bob",
  displayName: "Bob",
  isAdmin: false,
  disabled: false,
  totpEnabled: false,
  createdAt: 1,
  passkeyCount,
});
const pk = (id: string, name: string): PasskeyView => ({
  id,
  name,
  createdAt: Date.UTC(2026, 11, 1),
  lastUsedAt: null,
  synced: true,
  deviceType: "multi_device",
  transports: [],
  usable: true,
  rpId: "localhost",
});

beforeEach(() => vi.restoreAllMocks());
afterEach(cleanup);

describe("Admin user detail: passkeys", () => {
  it("shows the count; no list button when there are none (or an older server)", () => {
    render(AdminPasskeys, { user: user(0), onchange: vi.fn() });
    expect(screen.getByText("Passkeys: 0")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show passkeys" })).toBeNull();
    cleanup();
    render(AdminPasskeys, { user: user(undefined), onchange: vi.fn() });
    expect(screen.getByText("Passkeys: 0")).toBeInTheDocument();
  });

  it("lists them on request and removes one after confirming", async () => {
    vi.spyOn(passkeyApi, "adminList").mockResolvedValue({
      passkeys: [pk("p1", "Laptop"), pk("p2", "YubiKey")],
    });
    const remove = vi.spyOn(passkeyApi, "adminRemove").mockResolvedValue({ ok: true });
    const onchange = vi.fn();
    render(AdminPasskeys, { user: user(2), onchange });
    await fireEvent.click(screen.getByRole("button", { name: "Show passkeys" }));
    expect(await screen.findByText("Laptop")).toBeInTheDocument();
    expect(screen.getByText("YubiKey")).toBeInTheDocument();
    expect(passkeyApi.adminList).toHaveBeenCalledWith("u2");
    await fireEvent.click(screen.getByRole("button", { name: "Remove passkey Laptop" }));
    expect(remove).not.toHaveBeenCalled(); // asks first
    await fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith("u2", "p1"));
    await waitFor(() => expect(screen.queryByText("Laptop")).toBeNull());
    expect(onchange).toHaveBeenCalledWith(1);
  });

  it("removes all after confirming, and says sessions stay", async () => {
    vi.spyOn(passkeyApi, "adminList").mockResolvedValue({ passkeys: [pk("p1", "Laptop")] });
    const all = vi.spyOn(passkeyApi, "adminRemoveAll").mockResolvedValue({ removed: 1 });
    const onchange = vi.fn();
    render(AdminPasskeys, { user: user(1), onchange });
    await fireEvent.click(screen.getByRole("button", { name: "Show passkeys" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Remove all passkeys" }));
    expect(
      screen.getByText("Remove all of Bob's passkeys? They can still sign in with their password."),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(all).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Remove all passkeys" }));
    await fireEvent.click(screen.getByRole("button", { name: "Remove all" }));
    await waitFor(() => expect(all).toHaveBeenCalledWith("u2"));
    expect(await screen.findByRole("status")).toHaveTextContent("Their sessions stay signed in.");
    expect(onchange).toHaveBeenCalledWith(0);
  });
});
