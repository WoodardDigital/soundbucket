import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const goto = vi.fn();
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => goto(...a) }));
vi.mock("$app/state", () => ({ page: { url: new URL("http://x/login"), params: {} } }));

import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import Login from "./+page.svelte";

async function fill(user: string, pass: string) {
  await fireEvent.input(screen.getByLabelText("Username"), { target: { value: user } });
  await fireEvent.input(screen.getByLabelText("Password"), { target: { value: pass } });
  await fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

beforeEach(() => {
  vi.restoreAllMocks();
  goto.mockReset();
  session.challenge = null;
});

describe("Login", () => {
  it("shows a friendly error for bad credentials", async () => {
    vi.spyOn(api, "login").mockRejectedValue(
      new ApiError({ kind: "http", status: 401, code: "invalid_credentials" }),
    );
    render(Login);
    await fill("ann", "wrong-password");
    expect(await screen.findByRole("alert")).toHaveTextContent("Wrong username or password");
    expect(goto).not.toHaveBeenCalled();
  });

  it("shows the lockout message on 429", async () => {
    vi.spyOn(api, "login").mockRejectedValue(
      new ApiError({ kind: "http", status: 429, code: "rate_limited", retryAfterSec: 720 }),
    );
    render(Login);
    await fill("ann", "x");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Too many attempts. Try again in 12 minutes.",
    );
  });

  it("stores the challenge in memory and goes to the TOTP step", async () => {
    vi.spyOn(api, "login").mockResolvedValue({ mfa: { mfaRequired: true, challenge: "ch-1" } });
    render(Login);
    await fill("ann", "pw");
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/login/totp"));
    expect(session.challenge).toBe("ch-1");
  });

  it("signs in and goes home, or to /enrol when 2FA setup is required", async () => {
    vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
    vi.spyOn(api, "login").mockResolvedValue({
      session: { user: {}, mfaSetupRequired: true, expiresAt: 1 },
    } as never);
    render(Login);
    await fill("ann", "pw");
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/enrol"));
  });

  it("asks for an invite link and extracts the code", async () => {
    render(Login);
    await fireEvent.click(screen.getByRole("button", { name: "Accept it here" }));
    await fireEvent.input(screen.getByLabelText("Invite code or link"), {
      target: { value: "https://sb.example.com/invite/abc123" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(goto).toHaveBeenCalledWith("/invite/abc123");
  });
});
