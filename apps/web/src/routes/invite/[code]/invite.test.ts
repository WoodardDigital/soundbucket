import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const goto = vi.fn();
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => goto(...a) }));
vi.mock("$app/state", () => ({
  page: { url: new URL("http://x/invite/abc"), params: { code: "abc" } },
}));

import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import Invite from "./+page.svelte";

beforeEach(() => {
  vi.restoreAllMocks();
  goto.mockReset();
});

describe("Invite", () => {
  it("shows the expired state with a way back", async () => {
    vi.spyOn(api, "invite").mockResolvedValue({ valid: false, expiresAt: null });
    render(Invite);
    expect(await screen.findByText("This invite has expired")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute("href", "/login");
  });

  it("treats 410 as expired", async () => {
    vi.spyOn(api, "invite").mockRejectedValue(
      new ApiError({ kind: "http", status: 410, code: "invite_expired" }),
    );
    render(Invite);
    expect(await screen.findByText("This invite has expired")).toBeInTheDocument();
  });

  it("accepts a valid invite without listing libraries", async () => {
    vi.spyOn(api, "invite").mockResolvedValue({ valid: true, expiresAt: 1 });
    const accept = vi
      .spyOn(api, "acceptInvite")
      .mockResolvedValue({ user: {}, mfaSetupRequired: false, expiresAt: 1 } as never);
    vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
    render(Invite);
    await fireEvent.input(await screen.findByLabelText("Username"), { target: { value: "bob" } });
    await fireEvent.input(screen.getByLabelText("Password"), {
      target: { value: "long enough pw" },
    });
    await fireEvent.input(screen.getByLabelText("Confirm password"), {
      target: { value: "long enough pw" },
    });
    expect(screen.queryByText(/shared these libraries/)).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/"));
    expect(accept).toHaveBeenCalledWith("abc", { username: "bob", password: "long enough pw" });
  });
});
