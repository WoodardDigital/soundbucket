import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/player/engine.svelte", () => ({ player: { unload: vi.fn() } }));
vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  const fns = [
    "adminUsers",
    "adminUpdateUser",
    "adminResetPassword",
    "adminResetTotp",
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
import { passkeyApi } from "$lib/api/passkeys";
import {
  installWebAuthn,
  mePasskeys,
  REQUEST_OPTIONS,
  uninstallWebAuthn,
} from "$lib/auth/passkey-fakes";
import { session } from "$lib/auth/session.svelte";
import Admin from "./+page.svelte";

const a = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
afterEach(() => {
  cleanup();
  uninstallWebAuthn();
});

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

const stepUpErr = (code: string, factors: string[]) => {
  const e = new ApiError({ kind: "http", status: 403, code });
  e.factors = factors;
  return e;
};

describe("Admin: passkeys", () => {
  it("shows another member's passkey count, and the reset link says it keeps them", async () => {
    a.adminUsers.mockResolvedValue({
      users: [user("root", { isAdmin: true }), user("ben", { passkeyCount: 2 })],
    });
    a.adminResetPassword.mockResolvedValue({ url: "https://x/reset/abc", expiresAt: 1 });
    render(Admin);
    await fireEvent.click(await screen.findByRole("button", { name: "Open BEN" }));
    expect(screen.getByText("Passkeys: 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show passkeys" })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
    expect(await screen.findByText("This does not remove their 2 passkeys.")).toBeInTheDocument();
  });

  it("removing all updates the count on the page", async () => {
    a.adminUsers.mockResolvedValue({
      users: [user("root", { isAdmin: true }), user("ben", { passkeyCount: 1 })],
    });
    vi.spyOn(passkeyApi, "adminList").mockResolvedValue({
      passkeys: [
        {
          id: "p1",
          name: "Laptop",
          createdAt: 1,
          lastUsedAt: null,
          synced: true,
          deviceType: "multi_device",
          transports: [],
          usable: true,
          rpId: "localhost",
        },
      ],
    });
    vi.spyOn(passkeyApi, "adminRemoveAll").mockResolvedValue({ removed: 1 });
    render(Admin);
    await fireEvent.click(await screen.findByRole("button", { name: "Open BEN" }));
    await fireEvent.click(screen.getByRole("button", { name: "Show passkeys" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Remove all passkeys" }));
    await fireEvent.click(screen.getByRole("button", { name: "Remove all" }));
    expect(await screen.findByText("Passkeys: 0")).toBeInTheDocument();
  });

  it("the signed-in admin's own row has no passkey actions", async () => {
    a.adminUsers.mockResolvedValue({ users: [user("root", { isAdmin: true, passkeyCount: 3 })] });
    render(Admin);
    await fireEvent.click(await screen.findByRole("button", { name: "Open ROOT" }));
    expect(screen.queryByTestId("admin-passkeys")).toBeNull();
  });

  it("a step-up action can be confirmed with the admin's own passkey", async () => {
    installWebAuthn();
    session.me = { ...session.me, passkeys: mePasskeys({ count: 1 }) } as never;
    vi.spyOn(passkeyApi, "stepUpOptions").mockResolvedValue({
      ceremony: "s1",
      publicKey: REQUEST_OPTIONS,
    });
    a.adminResetPassword
      .mockRejectedValueOnce(stepUpErr("step_up_required", ["password", "totp", "passkey"]))
      .mockResolvedValueOnce({ url: "https://x/reset/pk", expiresAt: 1 });
    render(Admin);
    await fireEvent.click(await screen.findByRole("button", { name: "Open BEN" }));
    await fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Use a passkey instead" }));
    expect(await screen.findByDisplayValue("https://x/reset/pk")).toBeInTheDocument();
    const body = a.adminResetPassword.mock.calls[1][1];
    expect(Object.keys(body)).toEqual(["passkey"]);
    expect(body.passkey.ceremony).toBe("s1");
  });
});
