import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "$lib/api/client";
import { passkeyApi } from "$lib/api/passkeys";
import EnrolFlow from "./EnrolFlow.svelte";
import {
  ASSERTION_JSON,
  installWebAuthn,
  mePasskeys,
  REQUEST_OPTIONS,
  uninstallWebAuthn,
} from "./passkey-fakes";
import { session } from "./session.svelte";

const USE = "Use a passkey instead";

beforeEach(() => {
  vi.restoreAllMocks();
  installWebAuthn();
  session.me = { id: "u", libraries: [], passkeys: mePasskeys({ count: 1 }) } as never;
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

describe("Two-factor setup from Account with a passkey", () => {
  it("starts with a passkey instead of the password", async () => {
    const begin = vi.spyOn(passkeyApi, "totpBegin").mockResolvedValue({
      secret: "JBSWY3DPEHPK3PXP",
      otpauthUri: "otpauth://totp/SoundBucket:ann?secret=JBSWY3DPEHPK3PXP",
    });
    const pwBegin = vi.spyOn(api, "totpBegin");
    render(EnrolFlow, { onfinish: vi.fn() });
    await fireEvent.click(screen.getByRole("button", { name: USE }));
    await waitFor(() =>
      expect(begin).toHaveBeenCalledWith({ ceremony: "s1", response: ASSERTION_JSON }),
    );
    expect(await screen.findByText("Add your authenticator")).toBeInTheDocument();
    expect(pwBegin).not.toHaveBeenCalled();
  });

  it("is not offered to a restricted session (it cannot reach the passkey routes)", () => {
    render(EnrolFlow, { onfinish: vi.fn(), restricted: true });
    expect(screen.queryByRole("button", { name: USE })).toBeNull();
  });
});
