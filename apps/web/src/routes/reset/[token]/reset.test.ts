import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const goto = vi.fn();
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => goto(...a) }));
vi.mock("$app/state", () => ({
  page: { url: new URL("http://x/reset/tok-1"), params: { token: "tok-1" } },
}));

import { ApiError, api } from "$lib/api/client";
import { isPublicRoute } from "$lib/auth/guards";
import Reset from "./+page.svelte";

async function fill(pw: string, again = pw) {
  await fireEvent.input(screen.getByLabelText("New password"), { target: { value: pw } });
  await fireEvent.input(screen.getByLabelText("Confirm password"), { target: { value: again } });
}

beforeEach(() => {
  vi.restoreAllMocks();
  goto.mockReset();
});
afterEach(cleanup);

describe("Reset password page", () => {
  it("is reachable while signed out", () => {
    expect(isPublicRoute("/reset/tok-1")).toBe(true);
  });

  it("needs matching passwords before it enables the button", async () => {
    render(Reset);
    const button = screen.getByRole("button", { name: "Set password" });
    await fill("a long password", "a different one");
    expect(screen.getByText("Passwords do not match.")).toBeInTheDocument();
    expect(button).toBeDisabled();
    await fill("a long password");
    expect(button).not.toBeDisabled();
  });

  it("sets the password and goes to sign in with a note", async () => {
    const reset = vi.spyOn(api, "resetPassword").mockResolvedValue({ ok: true });
    render(Reset);
    await fill("a long password");
    await fireEvent.click(screen.getByRole("button", { name: "Set password" }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/login?reset=1"));
    expect(reset).toHaveBeenCalledWith("tok-1", "a long password");
  });

  it("shows the password rules message", async () => {
    vi.spyOn(api, "resetPassword").mockRejectedValue(
      new ApiError({ kind: "http", status: 400, code: "invalid_password" }),
    );
    render(Reset);
    await fill("short");
    await fireEvent.click(screen.getByRole("button", { name: "Set password" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Password must be 12 to 256");
    expect(goto).not.toHaveBeenCalled();
  });

  it("shows a plain message for an expired or used link", async () => {
    vi.spyOn(api, "resetPassword").mockRejectedValue(
      new ApiError({ kind: "http", status: 410, code: "invalid_reset_token" }),
    );
    render(Reset);
    await fill("a long password");
    await fireEvent.click(screen.getByRole("button", { name: "Set password" }));
    expect(await screen.findByText("This link has expired")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute("href", "/login");
  });
});
