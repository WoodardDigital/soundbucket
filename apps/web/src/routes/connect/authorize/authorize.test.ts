import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$app/state", () => ({
  page: { url: new URL("http://x/connect/authorize?request=r1"), params: {} },
}));

import { ApiError, api } from "$lib/api/client";
import { passkeyApi } from "$lib/api/passkeys";
import { nav } from "$lib/auth/next";
import {
  ASSERTION_JSON,
  installWebAuthn,
  mePasskeys,
  REQUEST_OPTIONS,
  uninstallWebAuthn,
} from "$lib/auth/passkey-fakes";
import { session } from "$lib/auth/session.svelte";
import Authorize from "./+page.svelte";

const view = (over: Record<string, unknown> = {}) => ({
  id: "r1",
  clientName: "Claude",
  clientKind: "metadata",
  clientHost: "claude.ai",
  redirectHost: "claude.ai",
  scopes: ["library:read", "library:write"],
  requiredScopes: ["library:read"],
  totpRequiredForAdminScopes: false,
  reconnect: false,
  ...over,
});
const adminView = () =>
  view({
    scopes: ["library:read", "library:write", "admin:read", "admin:write"],
    totpRequiredForAdminScopes: true,
  });
const http = (status: number, code: string) => new ApiError({ kind: "http", status, code });

let hard: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.restoreAllMocks();
  hard = vi.spyOn(nav, "hard").mockImplementation(() => {});
});
afterEach(cleanup);

describe("Consent screen", () => {
  it("names the client and host, and lists scopes with library:read locked on", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue(view() as never);
    render(Authorize);
    expect(
      await screen.findByRole("heading", {
        name: "claude.ai wants to connect to your SoundBucket",
      }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("client-host")).toHaveTextContent("claude.ai");
    expect(screen.getByTestId("client-name")).toHaveTextContent('"Claude"');
    expect(screen.queryByTestId("unverified")).toBeNull();
    const read = screen.getByRole("checkbox", { name: /See your library/ });
    expect(read).toBeChecked();
    expect(read).toBeDisabled();
    const write = screen.getByRole("checkbox", { name: /Change your playlists and likes/ });
    expect(write).toBeChecked();
    expect(write).not.toBeDisabled();
    expect(screen.getByRole("note")).toHaveTextContent("It can change your playlists and likes");
    expect(screen.queryByLabelText("6-digit code")).toBeNull();
  });

  it("says when the app is already connected", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue(view({ reconnect: true }) as never);
    render(Authorize);
    expect(await screen.findByTestId("reconnect")).toHaveTextContent(
      "already connected. Approving updates its access.",
    );
  });

  it("drops the warning when write is unticked, and sends only the ticked scopes", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue(view() as never);
    const consent = vi
      .spyOn(api, "oauthConsent")
      .mockResolvedValue({ redirectUrl: "https://claude.ai/cb?code=abc&state=s" });
    render(Authorize);
    await fireEvent.click(await screen.findByRole("checkbox", { name: /Change your playlists/ }));
    expect(screen.queryByRole("note")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() =>
      expect(consent).toHaveBeenCalledWith({
        request: "r1",
        approve: true,
        scopes: ["library:read"],
      }),
    );
    expect(hard).toHaveBeenCalledWith("https://claude.ai/cb?code=abc&state=s");
  });

  it("asks for a code only while an admin scope is ticked, and sends it", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue(adminView() as never);
    const consent = vi
      .spyOn(api, "oauthConsent")
      .mockResolvedValue({ redirectUrl: "https://claude.ai/cb?code=abc" });
    render(Authorize);
    await screen.findByRole("checkbox", { name: /Look things up as an admin/ });
    // Admin scopes start unticked: no code field until the member ticks one.
    expect(screen.queryByLabelText("6-digit code")).toBeNull();
    const allow = screen.getByRole("button", { name: "Allow" });
    expect(allow).not.toBeDisabled();
    await fireEvent.click(screen.getByRole("checkbox", { name: /Look things up as an admin/ }));
    const code = screen.getByLabelText("6-digit code");
    expect(code).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("as an admin");
    expect(allow).toBeDisabled();

    await fireEvent.input(screen.getByLabelText("6-digit code"), { target: { value: "123456" } });
    await fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() =>
      expect(consent).toHaveBeenCalledWith({
        request: "r1",
        approve: true,
        scopes: ["library:read", "library:write", "admin:read"],
        totpCode: "123456",
      }),
    );
  });

  it("starts admin scopes unticked, with a warning, even when the app asked for them", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue(adminView() as never);
    const consent = vi
      .spyOn(api, "oauthConsent")
      .mockResolvedValue({ redirectUrl: "https://claude.ai/cb?code=abc" });
    render(Authorize);
    const read = await screen.findByRole("checkbox", { name: /Look things up as an admin/ });
    const write = screen.getByRole("checkbox", { name: /Do admin jobs/ });
    expect(read).not.toBeChecked();
    expect(write).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /Change your playlists/ })).toBeChecked();
    expect(screen.getByTestId("admin-warning")).toHaveTextContent("create accounts and invites");
    expect(screen.getByTestId("admin-warning")).toHaveTextContent("trick an assistant");
    await fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() =>
      expect(consent).toHaveBeenCalledWith({
        request: "r1",
        approve: true,
        scopes: ["library:read", "library:write"],
      }),
    );
  });

  it("labels a self-registered app as unverified and shows where it redirects", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue(
      view({ clientKind: "dynamic", clientHost: null, clientName: "Totally Claude" }) as never,
    );
    render(Authorize);
    expect(await screen.findByTestId("unverified")).toHaveTextContent(
      "Unverified app (self-registered)",
    );
    expect(screen.queryByTestId("client-host")).toBeNull();
    expect(screen.getByText("claude.ai")).toBeInTheDocument();
  });

  it("accepts a recovery code instead", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue(adminView() as never);
    const consent = vi
      .spyOn(api, "oauthConsent")
      .mockResolvedValue({ redirectUrl: "https://claude.ai/cb?code=abc" });
    render(Authorize);
    await fireEvent.click(await screen.findByRole("checkbox", { name: /Do admin jobs/ }));
    await fireEvent.click(
      await screen.findByRole("button", { name: "Use a recovery code instead" }),
    );
    await fireEvent.input(screen.getByLabelText("Recovery code"), {
      target: { value: "abcd-efgh-ijkl" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(consent).toHaveBeenCalled());
    const sent = consent.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent.recoveryCode).toBe("abcd-efgh-ijkl");
    expect(sent.totpCode).toBeUndefined();
  });

  it("Cancel sends a denial and follows the redirect it gets back", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue(view() as never);
    const consent = vi
      .spyOn(api, "oauthConsent")
      .mockResolvedValue({ redirectUrl: "https://claude.ai/cb?error=access_denied&state=s" });
    render(Authorize);
    await fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(consent).toHaveBeenCalledWith({ request: "r1", approve: false, scopes: [] }),
    );
    expect(hard).toHaveBeenCalledWith("https://claude.ai/cb?error=access_denied&state=s");
  });

  it("refuses to follow a redirect that is not a web address", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue(view() as never);
    vi.spyOn(api, "oauthConsent").mockResolvedValue({ redirectUrl: "javascript:alert(1)" });
    render(Authorize);
    await fireEvent.click(await screen.findByRole("button", { name: "Allow" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("can't open");
    expect(hard).not.toHaveBeenCalled();
  });

  it("shows a wrong-code error and keeps the form", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue(adminView() as never);
    vi.spyOn(api, "oauthConsent").mockRejectedValue(http(403, "invalid_code"));
    render(Authorize);
    await fireEvent.click(await screen.findByRole("checkbox", { name: /Do admin jobs/ }));
    await fireEvent.input(await screen.findByLabelText("6-digit code"), {
      target: { value: "000000" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("That code isn't right");
    expect(screen.getByLabelText("6-digit code")).toHaveValue("");
    expect(hard).not.toHaveBeenCalled();
  });

  it("explains totp_required and links to account security", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue(adminView() as never);
    vi.spyOn(api, "oauthConsent").mockRejectedValue(http(403, "totp_required"));
    render(Authorize);
    await fireEvent.click(await screen.findByRole("checkbox", { name: /Do admin jobs/ }));
    await fireEvent.input(await screen.findByLabelText("6-digit code"), {
      target: { value: "123456" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("two-factor");
    expect(screen.getByRole("link", { name: /Set up two-factor/ })).toHaveAttribute(
      "href",
      "/library/account",
    );
  });

  it.each([404, 410])("shows the expired page when the request is gone (%i)", async (status) => {
    vi.spyOn(api, "oauthRequest").mockRejectedValue(http(status, "request_not_found"));
    render(Authorize);
    expect(
      await screen.findByText("This request has expired. Start again from your app."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  });

  it("shows the expired page when the request disappears before approving", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue(view() as never);
    vi.spyOn(api, "oauthConsent").mockRejectedValue(http(404, "request_not_found"));
    render(Authorize);
    await fireEvent.click(await screen.findByRole("button", { name: "Allow" }));
    expect(
      await screen.findByText("This request has expired. Start again from your app."),
    ).toBeInTheDocument();
  });

  it("shows other load errors plainly", async () => {
    vi.spyOn(api, "oauthRequest").mockRejectedValue(http(500, "internal"));
    render(Authorize);
    expect(await screen.findByRole("alert")).toHaveTextContent("The server had a problem");
  });
});

describe("Consent screen with a passkey", () => {
  const USE = "Use a passkey instead";
  beforeEach(() => {
    installWebAuthn();
    session.me = { id: "u1", passkeys: mePasskeys({ count: 1 }) } as never;
    vi.spyOn(passkeyApi, "stepUpOptions").mockResolvedValue({
      ceremony: "s1",
      publicKey: REQUEST_OPTIONS,
    });
  });
  afterEach(() => {
    uninstallWebAuthn();
    session.me = null;
  });

  it("offers a passkey in place of the code for admin scopes, and sends only the passkey", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue({
      ...adminView(),
      passkeyAllowedForAdminScopes: true,
    } as never);
    const consent = vi
      .spyOn(api, "oauthConsent")
      .mockResolvedValue({ redirectUrl: "https://claude.ai/cb?code=pk" });
    render(Authorize);
    await screen.findByRole("checkbox", { name: /Do admin jobs/ });
    expect(screen.queryByRole("button", { name: USE })).toBeNull(); // only with an admin scope ticked
    await fireEvent.click(screen.getByRole("checkbox", { name: /Do admin jobs/ }));
    await fireEvent.click(await screen.findByRole("button", { name: USE }));
    await waitFor(() => expect(consent).toHaveBeenCalled());
    const body = consent.mock.calls[0][0];
    expect(body.passkey).toEqual({ ceremony: "s1", response: ASSERTION_JSON });
    expect(body.totpCode).toBeUndefined();
    expect(body.recoveryCode).toBeUndefined();
    expect(body.scopes).toContain("admin:write");
    await waitFor(() => expect(hard).toHaveBeenCalledWith("https://claude.ai/cb?code=pk"));
  });

  it("does not offer it when the server says the user has no passkey that works here", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue({
      ...adminView(),
      passkeyAllowedForAdminScopes: false,
    } as never);
    render(Authorize);
    await fireEvent.click(await screen.findByRole("checkbox", { name: /Do admin jobs/ }));
    expect(screen.getByLabelText("6-digit code")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: USE })).toBeNull();
  });

  it("shows a failed passkey clearly and keeps the form", async () => {
    vi.spyOn(api, "oauthRequest").mockResolvedValue({
      ...adminView(),
      passkeyAllowedForAdminScopes: true,
    } as never);
    vi.spyOn(api, "oauthConsent").mockRejectedValue(http(403, "invalid_passkey"));
    render(Authorize);
    await fireEvent.click(await screen.findByRole("checkbox", { name: /Do admin jobs/ }));
    await fireEvent.click(await screen.findByRole("button", { name: USE }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That passkey didn't work. Try again.",
    );
    expect(screen.getByRole("button", { name: USE })).toBeInTheDocument();
    expect(hard).not.toHaveBeenCalled();
  });
});
