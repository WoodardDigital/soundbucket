import type { MeResponse } from "@soundbucket/api";
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import PasskeysLeft from "./PasskeysLeft.svelte";
import { passkeysLeft } from "./passkeys";
import { session } from "./session.svelte";

afterEach(() => {
  cleanup();
  session.me = null;
});

describe("passkeysLeft", () => {
  it("prefers the count in the server's answer", () => {
    expect(passkeysLeft({ ok: true, passkeysRemaining: 2 }, { available: true, count: 5 })).toBe(2);
    expect(passkeysLeft({ passkeysRemaining: 0 }, { available: true, count: 5 })).toBe(0);
  });
  it("falls back to /api/me, and to nothing", () => {
    expect(passkeysLeft({ ok: true }, { available: true, count: 3 })).toBe(3);
    expect(passkeysLeft({ ok: true }, { available: false, count: 3 })).toBeNull();
    expect(passkeysLeft({ ok: true })).toBeNull();
    expect(passkeysLeft(undefined, null)).toBeNull();
  });
});

describe("PasskeysLeft", () => {
  it("says how many can still sign in and links to the Passkeys section", () => {
    render(PasskeysLeft, { count: 2 });
    expect(screen.getByTestId("passkeys-left")).toHaveTextContent("2 passkeys can still sign in");
    expect(screen.getByRole("link", { name: "Review your passkeys" })).toHaveAttribute(
      "href",
      "/library/account#passkeys",
    );
  });
  it("is singular for one", () => {
    render(PasskeysLeft, { count: 1 });
    expect(screen.getByTestId("passkeys-left")).toHaveTextContent("1 passkey can still");
  });
  it("shows nothing for none or unknown", () => {
    render(PasskeysLeft, { count: 0 });
    render(PasskeysLeft, { count: null });
    expect(screen.queryByTestId("passkeys-left")).toBeNull();
  });
  it("shows nothing when passkeys are off on this server", () => {
    session.me = { passkeys: { available: false, rpId: null, count: 2 } } as unknown as MeResponse;
    render(PasskeysLeft, { count: 2 });
    expect(screen.queryByTestId("passkeys-left")).toBeNull();
  });
});
