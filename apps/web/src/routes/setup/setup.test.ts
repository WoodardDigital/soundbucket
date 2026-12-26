import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const goto = vi.fn();
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => goto(...a) }));

import { api } from "$lib/api/client";
import { passkeyApi } from "$lib/api/passkeys";
import { installWebAuthn, uninstallWebAuthn } from "$lib/auth/passkey-fakes";
import { session } from "$lib/auth/session.svelte";
import { toast } from "$lib/ui/toast.svelte";
import Setup from "./+page.svelte";

const type = (label: string, value: string) =>
  fireEvent.input(screen.getByLabelText(label), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  vi.restoreAllMocks();
  goto.mockReset();
  toast.items = [];
});

describe("Setup", () => {
  it("runs the three steps, creating the admin at the end of step 2", async () => {
    const setup = vi
      .spyOn(api, "setup")
      .mockResolvedValue({ user: {}, mfaSetupRequired: false, expiresAt: 1 } as never);
    const lib = vi.spyOn(api, "createLibrary").mockResolvedValue({
      library: { id: "l1" },
      warnings: [],
    });
    vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
    render(Setup);

    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    await type("Setup token", "tok-123");
    await click("Next");

    await type("Admin username", "admin");
    await type("Password", "correct horse battery");
    await type("Confirm password", "different");
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    expect(screen.getByText("Passwords do not match.")).toBeInTheDocument();
    await type("Confirm password", "correct horse battery");
    await click("Next");

    await waitFor(() =>
      expect(setup).toHaveBeenCalledWith({
        token: "tok-123",
        username: "admin",
        password: "correct horse battery",
      }),
    );

    expect(await screen.findByLabelText("Library name")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Audiobooks/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Music/ })).toBeEnabled();
    expect(screen.getByRole("radio", { name: /Podcasts/ })).toBeEnabled();
    expect(screen.queryByText("Coming soon")).toBeNull();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();

    await type("Bucket prefix", "audiobooks/");
    await click("Create library");
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/"));
    expect(lib).toHaveBeenCalledWith({ name: "Audiobooks", kind: "book", prefix: "audiobooks/" });
    expect(toast.items[0]?.text).toMatch(/first scan has started/);
  });

  it("goes straight to Enrol when the admin session is restricted, skipping the library step", async () => {
    vi.spyOn(api, "setup").mockResolvedValue({
      user: {},
      mfaSetupRequired: true,
      expiresAt: 1,
    } as never);
    const lib = vi.spyOn(api, "createLibrary");
    const refresh = vi.spyOn(session, "refresh").mockResolvedValue("restricted");
    render(Setup);

    await type("Setup token", "tok-123");
    await click("Next");
    await type("Admin username", "admin");
    await type("Password", "correct horse battery");
    await type("Confirm password", "correct horse battery");
    await click("Next");

    await waitFor(() => expect(goto).toHaveBeenCalledWith("/enrol"));
    expect(refresh).toHaveBeenCalled();
    expect(lib).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Library name")).toBeNull();
  });
});

describe("Setup: passkey offer", () => {
  afterEach(uninstallWebAuthn);

  it("offers a passkey after the admin account, then goes on to the library step", async () => {
    installWebAuthn();
    vi.spyOn(passkeyApi, "version").mockResolvedValue({
      version: "1",
      passkeys: { available: true, rpId: "localhost" },
    });
    vi.spyOn(api, "setup").mockResolvedValue({
      user: {},
      mfaSetupRequired: false,
      expiresAt: 1,
    } as never);
    render(Setup);
    await type("Setup token", "tok-123");
    await click("Next");
    await type("Admin username", "admin");
    await type("Password", "correct horse battery");
    await type("Confirm password", "correct horse battery");
    await click("Next");
    expect(
      await screen.findByRole("heading", { name: "Sign in faster next time" }),
    ).toBeInTheDocument();
    await click("Not now");
    expect(await screen.findByText("Create your first library")).toBeInTheDocument();
  });

  it("goes straight to the library step when passkeys are not available", async () => {
    installWebAuthn();
    vi.spyOn(passkeyApi, "version").mockResolvedValue({ version: "1" });
    vi.spyOn(api, "setup").mockResolvedValue({
      user: {},
      mfaSetupRequired: false,
      expiresAt: 1,
    } as never);
    render(Setup);
    await type("Setup token", "tok-123");
    await click("Next");
    await type("Admin username", "admin");
    await type("Password", "correct horse battery");
    await type("Confirm password", "correct horse battery");
    await click("Next");
    expect(await screen.findByText("Create your first library")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Sign in faster next time" })).toBeNull();
  });
});
