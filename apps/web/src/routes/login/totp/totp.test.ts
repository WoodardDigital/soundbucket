import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const goto = vi.fn();
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => goto(...a) }));

import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import Totp from "./+page.svelte";

async function pasteCode(code: string) {
  await fireEvent.paste(screen.getByLabelText("Digit 1 of 6"), {
    clipboardData: { getData: () => code },
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
  goto.mockReset();
  session.challenge = "ch-1";
});

describe("TOTP sign-in", () => {
  it("auto-submits the sixth digit with the stored challenge", async () => {
    vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
    const mfa = vi
      .spyOn(api, "loginMfa")
      .mockResolvedValue({ user: {}, mfaSetupRequired: false, expiresAt: 1 } as never);
    render(Totp);
    await pasteCode("123456");
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/"));
    expect(mfa).toHaveBeenCalledWith("ch-1", { code: "123456" });
  });

  it("shows a wrong-code error and clears the boxes", async () => {
    vi.spyOn(api, "loginMfa").mockRejectedValue(
      new ApiError({ kind: "http", status: 401, code: "invalid_code" }),
    );
    render(Totp);
    await pasteCode("111111");
    expect(await screen.findByRole("alert")).toHaveTextContent("Wrong code. Try again.");
    expect((screen.getByLabelText("Digit 1 of 6") as HTMLInputElement).value).toBe("");
  });

  it("returns to /login when the challenge expired", async () => {
    vi.spyOn(api, "loginMfa").mockRejectedValue(
      new ApiError({ kind: "http", status: 401, code: "invalid_challenge" }),
    );
    render(Totp);
    await pasteCode("111111");
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/login?expired=1"));
    expect(session.challenge).toBeNull();
  });

  it("shows the lockout state on 429", async () => {
    vi.spyOn(api, "loginMfa").mockRejectedValue(
      new ApiError({ kind: "http", status: 429, code: "rate_limited", retryAfterSec: 720 }),
    );
    render(Totp);
    await pasteCode("111111");
    expect(await screen.findByRole("alert")).toHaveTextContent("Try again in 12 minutes");
    expect(screen.getByLabelText("Digit 1 of 6")).toBeDisabled();
  });

  it("switches to a recovery code field", async () => {
    const mfa = vi
      .spyOn(api, "loginMfa")
      .mockResolvedValue({ user: {}, mfaSetupRequired: false, expiresAt: 1 } as never);
    vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
    render(Totp);
    await fireEvent.click(screen.getByRole("button", { name: "Use a recovery code instead" }));
    await fireEvent.input(screen.getByLabelText("Recovery code"), {
      target: { value: "k4f9-2mxq" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(mfa).toHaveBeenCalledWith("ch-1", { recoveryCode: "k4f9-2mxq" }));
  });
});
