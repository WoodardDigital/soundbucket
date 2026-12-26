import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
const h = vi.hoisted(() => ({
  changePassword: vi.fn(),
  recoveryCodes: vi.fn(),
  totpDisable: vi.fn(),
}));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { sessions: vi.fn(async () => ({ sessions: [] })), me: vi.fn(), ...h },
}));

import { ApiError } from "$lib/api/client";
import { passkeyApi } from "$lib/api/passkeys";
import {
  ASSERTION_JSON,
  domError,
  installWebAuthn,
  mePasskeys,
  REQUEST_OPTIONS,
  uninstallWebAuthn,
} from "$lib/auth/passkey-fakes";
import { session } from "$lib/auth/session.svelte";
import Account from "./+page.svelte";

const PROOF = { ceremony: "s1", response: ASSERTION_JSON };

function signIn(count: number, totpEnabled = true) {
  session.me = {
    id: "u",
    username: "ben",
    displayName: "Ben",
    isAdmin: false,
    totpEnabled,
    libraries: [],
    preferences: {},
    passkeys: mePasskeys({ count }),
  } as never;
}

beforeEach(() => {
  vi.restoreAllMocks();
  for (const f of Object.values(h)) f.mockReset();
  installWebAuthn();
  session.onlineFlag = true;
  session.networkFailed = false;
  vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
  vi.spyOn(passkeyApi, "list").mockResolvedValue({ passkeys: [], max: 10 });
  vi.spyOn(passkeyApi, "stepUpOptions").mockResolvedValue({
    ceremony: "s1",
    publicKey: REQUEST_OPTIONS,
  });
});
afterEach(() => {
  cleanup();
  uninstallWebAuthn();
  session.me = null;
});

describe("Account: passkeys in place of the password", () => {
  it("places the Passkeys section between Change password and Two-factor", async () => {
    signIn(0);
    render(Account);
    const titles = screen.getAllByRole("heading", { level: 2 }).map((e) => e.textContent);
    const i = titles.indexOf("Passkeys");
    expect(titles[i - 1]).toBe("Change password");
    expect(titles[i + 1]).toBe("Two-factor authentication");
  });

  it("offers no passkey link without a passkey that works here", () => {
    signIn(0);
    render(Account);
    expect(screen.queryByRole("button", { name: "Use a passkey instead" })).toBeNull();
  });

  it("changes the password with a passkey instead of the current one", async () => {
    signIn(1);
    const change = vi.spyOn(passkeyApi, "changePassword").mockResolvedValue({ ok: true });
    render(Account);
    await fireEvent.click(screen.getByRole("button", { name: "Use a passkey instead" }));
    expect(screen.queryByLabelText("Current password")).toBeNull();
    await fireEvent.input(screen.getByLabelText("New password"), {
      target: { value: "a-new-long-password" },
    });
    await fireEvent.input(screen.getByLabelText("Confirm new password"), {
      target: { value: "a-new-long-password" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Update password" }));
    await waitFor(() => expect(change).toHaveBeenCalledWith("a-new-long-password", PROOF));
    expect(h.changePassword).not.toHaveBeenCalled();
    expect(await screen.findByText(/Password updated/)).toBeInTheDocument();
  });

  it("a cancelled passkey prompt changes nothing and shows nothing", async () => {
    signIn(1);
    (navigator.credentials.get as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      domError("NotAllowedError"),
    );
    const change = vi.spyOn(passkeyApi, "changePassword");
    render(Account);
    await fireEvent.click(screen.getByRole("button", { name: "Use a passkey instead" }));
    await fireEvent.input(screen.getByLabelText("New password"), {
      target: { value: "x".repeat(12) },
    });
    await fireEvent.input(screen.getByLabelText("Confirm new password"), {
      target: { value: "x".repeat(12) },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Update password" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Update password" })).toBeEnabled(),
    );
    expect(change).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("regenerates recovery codes with a passkey", async () => {
    signIn(1);
    const regen = vi
      .spyOn(passkeyApi, "recoveryCodes")
      .mockResolvedValue({ recoveryCodes: ["aaaa-bbbb-cccc"] });
    render(Account);
    await fireEvent.click(screen.getByRole("button", { name: "Regenerate recovery codes" }));
    const dialog = screen.getByRole("dialog");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Use a passkey instead" }));
    await waitFor(() => expect(regen).toHaveBeenCalledWith(PROOF));
    expect(await screen.findByText("aaaa-bbbb-cccc")).toBeInTheDocument();
    expect(h.recoveryCodes).not.toHaveBeenCalled();
  });

  it("turns two-factor off with a passkey; a failed one says so", async () => {
    signIn(1);
    const off = vi
      .spyOn(passkeyApi, "totpDisable")
      .mockRejectedValueOnce(new ApiError({ kind: "http", status: 403, code: "invalid_passkey" }))
      .mockResolvedValueOnce({ ok: true });
    vi.mocked(session.refresh).mockImplementation(async () => {
      session.me = { ...session.me, totpEnabled: false } as never;
      return "signed-in";
    });
    render(Account);
    await fireEvent.click(screen.getByRole("button", { name: "Disable 2FA" }));
    const dialog = screen.getByRole("dialog");
    const use = within(dialog).getByRole("button", { name: "Use a passkey instead" });
    await fireEvent.click(use);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "That passkey didn't work. Try again.",
    );
    await waitFor(() => expect(use).toBeEnabled());
    await fireEvent.click(use);
    await waitFor(() => expect(off).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Two-factor is off for this account.")).toBeInTheDocument();
  });
});
