import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const goto = vi.fn();
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => goto(...a) }));
vi.mock("$app/state", () => ({ page: { url: new URL("http://x/login"), params: {} } }));

import { ApiError, api } from "$lib/api/client";
import { passkeyApi } from "$lib/api/passkeys";
import { nav } from "$lib/auth/next";
import {
  ASSERTION_JSON,
  domError,
  installWebAuthn,
  REQUEST_OPTIONS,
  uninstallWebAuthn,
} from "$lib/auth/passkey-fakes";
import { session } from "$lib/auth/session.svelte";
import Login from "./+page.svelte";

const NEXT = "/oauth/authorize?client_id=c1&state=s";
const BUTTON = "Sign in with a passkey";
const http = (status: number, code: string, retryAfterSec?: number) =>
  new ApiError({ kind: "http", status, code, retryAfterSec });
const signedIn = (mfaSetupRequired = false) =>
  ({ user: {}, mfaSetupRequired, expiresAt: 1 }) as never;

let n = 0;
let hard: ReturnType<typeof vi.spyOn>;
let options: ReturnType<typeof vi.spyOn>;
let verify: ReturnType<typeof vi.spyOn>;

function serverPasskeys(available = true, rpId: string | null = "localhost") {
  vi.spyOn(passkeyApi, "version").mockResolvedValue({
    version: "1",
    passkeys: { available, rpId: available ? rpId : null },
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
  goto.mockReset();
  n = 0;
  hard = vi.spyOn(nav, "hard").mockImplementation(() => {});
  vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
  options = vi
    .spyOn(passkeyApi, "loginOptions")
    .mockImplementation(async () => ({ ceremony: `c${++n}`, publicKey: REQUEST_OPTIONS }));
  verify = vi.spyOn(passkeyApi, "loginVerify").mockResolvedValue(signedIn());
  session.challenge = null;
});
afterEach(() => {
  cleanup();
  uninstallWebAuthn();
  history.replaceState(null, "", "/");
});

describe("Login with a passkey: when the button shows", () => {
  it("shows the button when the server and browser support passkeys", async () => {
    installWebAuthn();
    serverPasskeys();
    render(Login);
    expect(await screen.findByRole("button", { name: BUTTON })).toBeEnabled();
  });

  it("hides it when the server has passkeys off (or is older and sends nothing)", async () => {
    installWebAuthn();
    serverPasskeys(false);
    render(Login);
    await waitFor(() => expect(passkeyApi.version).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });

  it("hides it on another host name than the passkey host", async () => {
    installWebAuthn();
    serverPasskeys(true, "sb.example.com");
    render(Login);
    await waitFor(() => expect(passkeyApi.version).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });

  it("does not even ask the server when the browser has no WebAuthn", async () => {
    const version = vi.spyOn(passkeyApi, "version");
    render(Login);
    await Promise.resolve();
    expect(version).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });

  it("is disabled while offline", async () => {
    installWebAuthn();
    serverPasskeys();
    session.onlineFlag = false;
    try {
      render(Login);
      expect(await screen.findByRole("button", { name: BUTTON })).toBeDisabled();
    } finally {
      session.onlineFlag = true;
    }
  });
});

describe("Login with a passkey: the button", () => {
  it("uses the prefetched options, verifies and goes home", async () => {
    const { get } = installWebAuthn();
    serverPasskeys();
    render(Login);
    await fireEvent.click(await screen.findByRole("button", { name: BUTTON }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/"));
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0].mediation).toBeUndefined();
    expect(verify).toHaveBeenCalledWith("c1", ASSERTION_JSON);
    expect(session.refresh).toHaveBeenCalled();
  });

  it("honours next exactly like a password sign-in", async () => {
    history.replaceState(null, "", `/login?next=${encodeURIComponent(NEXT)}`);
    installWebAuthn();
    serverPasskeys();
    render(Login);
    await fireEvent.click(await screen.findByRole("button", { name: BUTTON }));
    await waitFor(() => expect(hard).toHaveBeenCalledWith(NEXT));
    expect(goto).not.toHaveBeenCalled();
  });

  it("goes to enrolment (with next) when two-factor setup is required", async () => {
    history.replaceState(null, "", `/login?next=${encodeURIComponent(NEXT)}`);
    installWebAuthn();
    serverPasskeys();
    verify.mockResolvedValue(signedIn(true));
    render(Login);
    await fireEvent.click(await screen.findByRole("button", { name: BUTTON }));
    await waitFor(() =>
      expect(goto).toHaveBeenCalledWith(`/enrol?next=${encodeURIComponent(NEXT)}`),
    );
  });

  it("a cancel shows nothing, and the next tap uses new options", async () => {
    const { get } = installWebAuthn();
    serverPasskeys();
    get.mockRejectedValueOnce(domError("NotAllowedError"));
    render(Login);
    const button = await screen.findByRole("button", { name: BUTTON });
    await fireEvent.click(button);
    await waitFor(() => expect(options).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(verify).not.toHaveBeenCalled();
    await waitFor(() => expect(button).toBeEnabled());
    await fireEvent.click(button);
    await waitFor(() => expect(verify).toHaveBeenCalledWith("c2", ASSERTION_JSON));
  });

  it.each([
    [
      http(401, "invalid_credentials"),
      "That passkey isn't set up for this server. Sign in with your password, then add it in Account & security.",
    ],
    [http(401, "invalid_challenge"), "That took too long. Try again."],
    [http(429, "rate_limited", 600), "Too many attempts. Try again in 10 minutes."],
    [new ApiError({ kind: "network" }), "Can't reach the server. Check your connection."],
    [http(500, "internal"), "The server had a problem. Try again in a moment."],
  ])("shows a clear message for %s and fetches new options", async (err, text) => {
    installWebAuthn();
    serverPasskeys();
    verify.mockRejectedValueOnce(err);
    render(Login);
    await fireEvent.click(await screen.findByRole("button", { name: BUTTON }));
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    await waitFor(() => expect(options).toHaveBeenCalledTimes(2));
    expect(goto).not.toHaveBeenCalled();
  });

  it("hides the button when the server turns passkeys off", async () => {
    installWebAuthn();
    serverPasskeys();
    verify.mockRejectedValueOnce(http(404, "passkeys_unavailable"));
    render(Login);
    await fireEvent.click(await screen.findByRole("button", { name: BUTTON }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Passkeys aren't available on this server.",
    );
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
  });
});

describe("Login with a passkey: autofill (conditional UI)", () => {
  it("starts a conditional request and marks the username field for passkeys", async () => {
    const { get } = installWebAuthn({ conditional: true });
    serverPasskeys();
    render(Login);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(get.mock.calls[0][0].mediation).toBe("conditional");
    expect(screen.getByLabelText("Username")).toHaveAttribute("autocomplete", "username webauthn");
  });

  it("keeps plain autocomplete where conditional UI is not supported", async () => {
    const { get } = installWebAuthn({ conditional: false });
    serverPasskeys();
    render(Login);
    await screen.findByRole("button", { name: BUTTON });
    expect(screen.getByLabelText("Username")).toHaveAttribute("autocomplete", "username");
    expect(get).not.toHaveBeenCalled();
  });

  it("picking a passkey from autofill signs in and honours next", async () => {
    history.replaceState(null, "", `/login?next=${encodeURIComponent(NEXT)}`);
    const { get } = installWebAuthn({ conditional: true });
    get.mockImplementationOnce(async () =>
      (await import("$lib/auth/passkey-fakes")).assertionCred(),
    );
    serverPasskeys();
    render(Login);
    await waitFor(() => expect(verify).toHaveBeenCalledWith("c1", ASSERTION_JSON));
    await waitFor(() => expect(hard).toHaveBeenCalledWith(NEXT));
  });

  it("the button aborts the pending conditional request first, then asks modally", async () => {
    const { get } = installWebAuthn({ conditional: true });
    serverPasskeys();
    render(Login);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    const signal = get.mock.calls[0][0].signal as AbortSignal;
    await fireEvent.click(screen.getByRole("button", { name: BUTTON }));
    expect(signal.aborted).toBe(true);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(get.mock.calls[1][0].mediation).toBeUndefined();
    await waitFor(() => expect(verify).toHaveBeenCalledWith("c1", ASSERTION_JSON));
    expect(screen.queryByRole("alert")).toBeNull(); // the abort is not an error
  });

  it("a password sign-in aborts the pending conditional request", async () => {
    const { get } = installWebAuthn({ conditional: true });
    serverPasskeys();
    vi.spyOn(api, "login").mockResolvedValue({ session: signedIn() } as never);
    render(Login);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    const signal = get.mock.calls[0][0].signal as AbortSignal;
    await fireEvent.input(screen.getByLabelText("Username"), { target: { value: "ann" } });
    await fireEvent.input(screen.getByLabelText("Password"), { target: { value: "pw" } });
    await fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(signal.aborted).toBe(true);
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/"));
    expect(verify).not.toHaveBeenCalled();
  });

  it("re-arms with new options after a wrong password", async () => {
    const { get } = installWebAuthn({ conditional: true });
    serverPasskeys();
    vi.spyOn(api, "login").mockRejectedValue(http(401, "invalid_credentials"));
    render(Login);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await fireEvent.input(screen.getByLabelText("Username"), { target: { value: "ann" } });
    await fireEvent.input(screen.getByLabelText("Password"), { target: { value: "bad" } });
    await fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Wrong username or password");
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(get.mock.calls[1][0].mediation).toBe("conditional");
    expect(options).toHaveBeenCalledTimes(2);
  });

  it("stops while the page is hidden and re-arms when it is visible again", async () => {
    const { get } = installWebAuthn({ conditional: true });
    serverPasskeys();
    render(Login);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    const signal = get.mock.calls[0][0].signal as AbortSignal;
    const vis = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(signal.aborted).toBe(true);
    vis.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(options).toHaveBeenCalledTimes(2);
  });

  it("a browser that refuses the conditional request does not loop; the button still works", async () => {
    const { get } = installWebAuthn({ conditional: true });
    get.mockRejectedValueOnce(domError("NotAllowedError"));
    serverPasskeys();
    render(Login);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(get).toHaveBeenCalledTimes(1);
    expect(options).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: BUTTON }));
    await waitFor(() => expect(verify).toHaveBeenCalledWith("c1", ASSERTION_JSON));
  });

  it("leaving the page aborts the conditional request", async () => {
    const { get } = installWebAuthn({ conditional: true });
    serverPasskeys();
    const { unmount } = render(Login);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    const signal = get.mock.calls[0][0].signal as AbortSignal;
    unmount();
    expect(signal.aborted).toBe(true);
  });
});
