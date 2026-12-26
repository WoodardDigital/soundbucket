import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "$lib/api/client";
import { passkeyApi } from "$lib/api/passkeys";
import PasskeyOffer from "./PasskeyOffer.svelte";
import { CREATION_OPTIONS, installWebAuthn, uninstallWebAuthn } from "./passkey-fakes";

const added = {
  id: "p1",
  name: "This device",
  createdAt: 1,
  lastUsedAt: null,
  synced: true,
  deviceType: "multi_device" as const,
  transports: ["internal"],
  usable: true,
  rpId: "localhost",
};

beforeEach(() => {
  vi.restoreAllMocks();
  installWebAuthn();
});
afterEach(() => {
  cleanup();
  uninstallWebAuthn();
});

describe("PasskeyOffer (after invite or first-run)", () => {
  it("Not now continues without asking the server anything", async () => {
    const opts = vi.spyOn(passkeyApi, "registerOptions");
    const ondone = vi.fn();
    render(PasskeyOffer, { password: "pw", ondone });
    expect(screen.getByRole("heading", { name: "Sign in faster next time" })).toBeInTheDocument();
    expect(
      screen.getByText(/You can also do this later in Account & security/),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(ondone).toHaveBeenCalled();
    expect(opts).not.toHaveBeenCalled();
  });

  it("adds a passkey using the password just typed as the step-up", async () => {
    const opts = vi
      .spyOn(passkeyApi, "registerOptions")
      .mockResolvedValue({ ceremony: "r1", publicKey: CREATION_OPTIONS });
    const register = vi.spyOn(passkeyApi, "register").mockResolvedValue({ passkey: added });
    const ondone = vi.fn();
    render(PasskeyOffer, { password: "long enough pw", ondone });
    await fireEvent.click(screen.getByRole("button", { name: "Add a passkey" }));
    await waitFor(() => expect(opts).toHaveBeenCalledWith({ currentPassword: "long enough pw" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Create passkey" }));
    await waitFor(() => expect(register).toHaveBeenCalled());
    expect(register.mock.calls[0][0]).toBe("r1");
    expect(await screen.findByRole("heading", { name: "Passkey added" })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(ondone).toHaveBeenCalled();
  });

  it("shows an error and can still be skipped", async () => {
    vi.spyOn(passkeyApi, "registerOptions").mockRejectedValue(
      new ApiError({ kind: "http", status: 429, code: "rate_limited", retryAfterSec: 60 }),
    );
    const ondone = vi.fn();
    render(PasskeyOffer, { password: "pw", ondone });
    await fireEvent.click(screen.getByRole("button", { name: "Add a passkey" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Too many attempts. Try again in 1 minute.",
    );
    await fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(ondone).toHaveBeenCalled();
  });
});
