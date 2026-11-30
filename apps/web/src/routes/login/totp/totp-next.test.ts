import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const goto = vi.fn();
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => goto(...a) }));

import { api } from "$lib/api/client";
import { nav } from "$lib/auth/next";
import { session } from "$lib/auth/session.svelte";
import Totp from "./+page.svelte";

const NEXT = "/oauth/authorize?client_id=c1&state=s";

async function pasteCode() {
  await fireEvent.paste(screen.getByLabelText("Digit 1 of 6"), {
    clipboardData: { getData: () => "123456" },
  });
}
const result = (mfaSetupRequired: boolean) =>
  ({ user: {}, mfaSetupRequired, expiresAt: 1 }) as never;

let hard: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.restoreAllMocks();
  goto.mockReset();
  hard = vi.spyOn(nav, "hard").mockImplementation(() => {});
  vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
  session.challenge = "ch-1";
});
afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
});

describe("TOTP step with next", () => {
  it("returns to the authorize request with a full page load", async () => {
    history.replaceState(null, "", `/login/totp?next=${encodeURIComponent(NEXT)}`);
    vi.spyOn(api, "loginMfa").mockResolvedValue(result(false));
    render(Totp);
    await pasteCode();
    await waitFor(() => expect(hard).toHaveBeenCalledWith(NEXT));
    expect(goto).not.toHaveBeenCalled();
  });

  it("ignores an unsafe next", async () => {
    history.replaceState(null, "", `/login/totp?next=${encodeURIComponent("//evil.example")}`);
    vi.spyOn(api, "loginMfa").mockResolvedValue(result(false));
    render(Totp);
    await pasteCode();
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/"));
    expect(hard).not.toHaveBeenCalled();
  });

  it("goes to enrolment first and keeps next", async () => {
    history.replaceState(null, "", `/login/totp?next=${encodeURIComponent(NEXT)}`);
    vi.spyOn(api, "loginMfa").mockResolvedValue(result(true));
    render(Totp);
    await pasteCode();
    await waitFor(() =>
      expect(goto).toHaveBeenCalledWith(`/enrol?next=${encodeURIComponent(NEXT)}`),
    );
  });
});
