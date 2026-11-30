import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const goto = vi.fn();
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => goto(...a) }));
vi.mock("$app/state", () => ({ page: { url: new URL("http://x/login"), params: {} } }));

import { api } from "$lib/api/client";
import { nav } from "$lib/auth/next";
import { session } from "$lib/auth/session.svelte";
import Login from "./+page.svelte";

const NEXT = "/oauth/authorize?client_id=c1&state=s";

async function signIn() {
  await fireEvent.input(screen.getByLabelText("Username"), { target: { value: "ann" } });
  await fireEvent.input(screen.getByLabelText("Password"), { target: { value: "pw" } });
  await fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}
function at(next: string) {
  history.replaceState(null, "", `/login?next=${encodeURIComponent(next)}`);
}
const signedIn = (mfaSetupRequired: boolean) =>
  ({ session: { user: {}, mfaSetupRequired, expiresAt: 1 } }) as never;

let hard: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.restoreAllMocks();
  goto.mockReset();
  hard = vi.spyOn(nav, "hard").mockImplementation(() => {});
  vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
  session.challenge = null;
});
afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

describe("Login next handling", () => {
  it("returns to an /oauth/authorize path with a full page load", async () => {
    at(NEXT);
    vi.spyOn(api, "login").mockResolvedValue(signedIn(false));
    render(Login);
    await signIn();
    await waitFor(() => expect(hard).toHaveBeenCalledWith(NEXT));
    expect(goto).not.toHaveBeenCalled();
  });

  it.each([
    "//evil.example/x",
    "/\\evil.example",
    "https://evil.example/",
    "/library",
    "/oauth/token?x=1",
  ])("ignores %s and goes home", async (evil) => {
    at(evil);
    vi.spyOn(api, "login").mockResolvedValue(signedIn(false));
    render(Login);
    await signIn();
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/"));
    expect(hard).not.toHaveBeenCalled();
  });

  it("carries next through the two-factor step", async () => {
    at(NEXT);
    vi.spyOn(api, "login").mockResolvedValue({ mfa: { mfaRequired: true, challenge: "ch" } });
    render(Login);
    await signIn();
    await waitFor(() =>
      expect(goto).toHaveBeenCalledWith(`/login/totp?next=${encodeURIComponent(NEXT)}`),
    );
    expect(hard).not.toHaveBeenCalled();
  });

  it("carries next into forced enrolment", async () => {
    at(NEXT);
    vi.spyOn(api, "login").mockResolvedValue(signedIn(true));
    render(Login);
    await signIn();
    await waitFor(() =>
      expect(goto).toHaveBeenCalledWith(`/enrol?next=${encodeURIComponent(NEXT)}`),
    );
  });
});
