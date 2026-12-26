import type { PasskeyView } from "@soundbucket/api";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "$lib/api/client";
import { passkeyApi } from "$lib/api/passkeys";
import PasskeySection from "./PasskeySection.svelte";
import {
  ASSERTION_JSON,
  CREATION_OPTIONS,
  domError,
  installWebAuthn,
  mePasskeys,
  REQUEST_OPTIONS,
  uninstallWebAuthn,
} from "./passkey-fakes";
import { session } from "./session.svelte";

const DAY = 86_400_000;
const pk = (over: Partial<PasskeyView> = {}): PasskeyView => ({
  id: "p1",
  name: "Laptop",
  createdAt: new Date(2026, 11, 12, 12).getTime(),
  lastUsedAt: null,
  synced: true,
  deviceType: "multi_device",
  transports: ["internal", "hybrid"],
  usable: true,
  rpId: "localhost",
  ...over,
});
const http = (status: number, code: string, factors?: string[]) => {
  const e = new ApiError({ kind: "http", status, code });
  if (factors) e.factors = factors;
  return e;
};

function me(over: Record<string, unknown> = {}, passkeys: Record<string, unknown> = {}) {
  session.me = {
    id: "u1",
    username: "ann",
    isAdmin: false,
    totpEnabled: false,
    libraries: [],
    passkeys: mePasskeys(passkeys),
    ...over,
  } as never;
}
let list: ReturnType<typeof vi.spyOn>;
function rows(passkeys: PasskeyView[], max = 10) {
  list = vi.spyOn(passkeyApi, "list").mockResolvedValue({ passkeys, max });
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(session, "refreshMe").mockResolvedValue();
  installWebAuthn();
  me();
});
afterEach(() => {
  cleanup();
  uninstallWebAuthn();
  session.me = null;
  session.onlineFlag = true;
});

describe("Passkeys section: list", () => {
  it("lists name, dates and the synced / this-device pills", async () => {
    rows([
      pk({ lastUsedAt: Date.now() }),
      pk({
        id: "p2",
        name: "YubiKey",
        synced: false,
        deviceType: "single_device",
        lastUsedAt: Date.now() - DAY,
      }),
    ]);
    render(PasskeySection);
    const ul = await screen.findByRole("list", { name: "Passkeys" });
    const [a, b] = within(ul).getAllByRole("listitem");
    expect(a).toHaveTextContent("Laptop");
    expect(a).toHaveTextContent(/Added .*2026 · Last used today/);
    expect(a).toHaveTextContent("Synced");
    expect(b).toHaveTextContent("Last used yesterday");
    expect(b).toHaveTextContent("This device only");
    expect(screen.getByText(/Your password keeps working/)).toBeInTheDocument();
  });

  it("says Never used, and No passkeys yet when there are none", async () => {
    rows([pk()]);
    render(PasskeySection);
    expect(await screen.findByText(/Never used/)).toBeInTheDocument();
    cleanup();
    rows([]);
    render(PasskeySection);
    expect(await screen.findByText("No passkeys yet.")).toBeInTheDocument();
  });

  it("shows a row made for another host as unusable, with only Remove", async () => {
    rows([pk({ usable: false, rpId: "old.example.com", name: "Old" })]);
    render(PasskeySection);
    expect(
      await screen.findByText("Made for old.example.com. It doesn't work at this address."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rename passkey: Old" })).toBeNull();
    expect(screen.getByRole("button", { name: "Remove passkey: Old" })).toBeEnabled();
  });

  it("renames inline", async () => {
    rows([pk()]);
    const rename = vi
      .spyOn(passkeyApi, "rename")
      .mockResolvedValue({ passkey: pk({ name: "Work laptop" }) });
    render(PasskeySection);
    await fireEvent.click(await screen.findByRole("button", { name: "Rename passkey: Laptop" }));
    await fireEvent.input(screen.getByLabelText("Passkey name"), {
      target: { value: " Work laptop " },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(rename).toHaveBeenCalledWith("p1", "Work laptop"));
    expect(await screen.findByText("Work laptop")).toBeInTheDocument();
  });

  it("removes after confirming, and refreshes the count in /api/me", async () => {
    rows([pk()]);
    const remove = vi.spyOn(passkeyApi, "remove").mockResolvedValue({ ok: true });
    render(PasskeySection);
    await fireEvent.click(await screen.findByRole("button", { name: "Remove passkey: Laptop" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(
      "Remove “Laptop”? You won't be able to sign in with it any more. Also delete it from your device or password manager.",
    );
    expect(remove).not.toHaveBeenCalled();
    list.mockResolvedValue({ passkeys: [], max: 10 });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith("p1"));
    expect(await screen.findByText("No passkeys yet.")).toBeInTheDocument();
    expect(session.refreshMe).toHaveBeenCalled();
  });

  it("Cancel in the confirm sheet removes nothing", async () => {
    rows([pk()]);
    const remove = vi.spyOn(passkeyApi, "remove");
    render(PasskeySection);
    await fireEvent.click(await screen.findByRole("button", { name: "Remove passkey: Laptop" }));
    await fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }),
    );
    expect(remove).not.toHaveBeenCalled();
    expect(screen.getByText("Laptop")).toBeInTheDocument();
  });
});

describe("Passkeys section: add", () => {
  function startAdd() {
    return fireEvent.click(screen.getByRole("button", { name: "Add a passkey" }));
  }

  it("confirm with the password, create, name it", async () => {
    rows([]);
    const opts = vi
      .spyOn(passkeyApi, "registerOptions")
      .mockResolvedValue({ ceremony: "r1", publicKey: CREATION_OPTIONS });
    const register = vi
      .spyOn(passkeyApi, "register")
      .mockResolvedValue({ passkey: pk({ name: "This device" }) });
    const rename = vi
      .spyOn(passkeyApi, "rename")
      .mockResolvedValue({ passkey: pk({ name: "Phone" }) });
    render(PasskeySection);
    await screen.findByText("No passkeys yet.");
    await startAdd();
    expect(screen.getByRole("dialog")).toHaveTextContent("Confirm it's you");
    expect(screen.queryByRole("button", { name: "Use a passkey instead" })).toBeNull();
    await fireEvent.input(screen.getByLabelText("Your password"), { target: { value: "pw" } });
    await fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(opts).toHaveBeenCalledWith({ currentPassword: "pw" }));
    expect(
      await screen.findByText(
        "Your device or password manager will ask where to save the passkey.",
      ),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Create passkey" }));
    await waitFor(() => expect(register).toHaveBeenCalled());
    const [ceremony, response, name] = register.mock.calls[0];
    expect(ceremony).toBe("r1");
    expect(response.response.attestationObject).toBe("AgM");
    expect(name).toBe("This device");
    expect(await screen.findByText("Passkey added.")).toBeInTheDocument();
    await fireEvent.input(screen.getByLabelText("Name"), { target: { value: "Phone" } });
    await fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(rename).toHaveBeenCalledWith("p1", "Phone"));
    expect(session.refreshMe).toHaveBeenCalled();
  });

  it("asks for the authenticator code with two-factor on, and when the server wants it", async () => {
    rows([]);
    me({ totpEnabled: true });
    const opts = vi
      .spyOn(passkeyApi, "registerOptions")
      .mockRejectedValueOnce(http(403, "step_up_failed", ["password", "totp"]))
      .mockResolvedValueOnce({ ceremony: "r1", publicKey: CREATION_OPTIONS });
    render(PasskeySection);
    await screen.findByText("No passkeys yet.");
    await startAdd();
    await fireEvent.input(screen.getByLabelText("Your password"), { target: { value: "pw" } });
    await fireEvent.input(screen.getByLabelText("Authenticator code"), {
      target: { value: "123 456" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Wrong password or code");
    expect(opts).toHaveBeenCalledWith({ currentPassword: "pw", totpCode: "123456" });
    await fireEvent.input(screen.getByLabelText("Authenticator code"), {
      target: { value: "654321" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("button", { name: "Create passkey" })).toBeInTheDocument();
  });

  it("with a passkey already, offers to confirm with it instead", async () => {
    rows([pk()]);
    me({}, { count: 1 });
    vi.spyOn(passkeyApi, "stepUpOptions").mockResolvedValue({
      ceremony: "s1",
      publicKey: REQUEST_OPTIONS,
    });
    const opts = vi
      .spyOn(passkeyApi, "registerOptions")
      .mockResolvedValue({ ceremony: "r1", publicKey: CREATION_OPTIONS });
    render(PasskeySection);
    await screen.findByText("Laptop");
    await startAdd();
    await fireEvent.click(screen.getByRole("button", { name: "Use a passkey instead" }));
    await waitFor(() =>
      expect(opts).toHaveBeenCalledWith({ passkey: { ceremony: "s1", response: ASSERTION_JSON } }),
    );
    expect(await screen.findByRole("button", { name: "Create passkey" })).toBeInTheDocument();
  });

  it("a cancel in the browser stays on the create step silently", async () => {
    rows([]);
    vi.spyOn(passkeyApi, "registerOptions").mockResolvedValue({
      ceremony: "r1",
      publicKey: CREATION_OPTIONS,
    });
    const register = vi.spyOn(passkeyApi, "register");
    (navigator.credentials.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      domError("NotAllowedError"),
    );
    render(PasskeySection);
    await screen.findByText("No passkeys yet.");
    await startAdd();
    await fireEvent.input(screen.getByLabelText("Your password"), { target: { value: "pw" } });
    await fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const create = await screen.findByRole("button", { name: "Create passkey" });
    await fireEvent.click(create);
    await waitFor(() => expect(create).toBeEnabled());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(register).not.toHaveBeenCalled();
  });

  it("says when the device already has one (InvalidStateError)", async () => {
    rows([]);
    vi.spyOn(passkeyApi, "registerOptions").mockResolvedValue({
      ceremony: "r1",
      publicKey: CREATION_OPTIONS,
    });
    (navigator.credentials.create as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      domError("InvalidStateError"),
    );
    render(PasskeySection);
    await screen.findByText("No passkeys yet.");
    await startAdd();
    await fireEvent.input(screen.getByLabelText("Your password"), { target: { value: "pw" } });
    await fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Create passkey" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This device or key already has a passkey for your account.",
    );
  });

  it("a rejected registration goes back to confirm it's you, with the reason", async () => {
    rows([]);
    vi.spyOn(passkeyApi, "registerOptions").mockResolvedValue({
      ceremony: "r1",
      publicKey: CREATION_OPTIONS,
    });
    vi.spyOn(passkeyApi, "register").mockRejectedValue(http(400, "passkey_verification_failed"));
    render(PasskeySection);
    await screen.findByText("No passkeys yet.");
    await startAdd();
    await fireEvent.input(screen.getByLabelText("Your password"), { target: { value: "pw" } });
    await fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Create passkey" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That device or key can't be used. It must be able to check a PIN, fingerprint or face.",
    );
    expect(screen.getByLabelText("Your password")).toHaveValue("");
  });

  it("is disabled at the limit, with the reason", async () => {
    rows(
      Array.from({ length: 10 }, (_, i) => pk({ id: `p${i}`, name: `Key ${i}` })),
      10,
    );
    render(PasskeySection);
    expect(await screen.findByText("You have 10 passkeys, the most allowed.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add a passkey" })).toBeDisabled();
  });

  it("everything is disabled offline", async () => {
    rows([pk()]);
    session.onlineFlag = false;
    render(PasskeySection);
    await screen.findByText("Laptop");
    expect(screen.getByRole("button", { name: "Add a passkey" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Rename passkey: Laptop" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove passkey: Laptop" })).toBeDisabled();
  });
});

describe("Passkeys section: unavailable", () => {
  it("members see a plain sentence and no button; rows stay removable", async () => {
    rows([pk()]);
    me({}, { available: false, rpId: null, origin: null, reason: null });
    render(PasskeySection);
    expect(await screen.findByTestId("passkeys-off")).toHaveTextContent(
      /^Passkeys aren't available on this server\.$/,
    );
    expect(screen.queryByRole("button", { name: "Add a passkey" })).toBeNull();
    expect(await screen.findByRole("button", { name: "Remove passkey: Laptop" })).toBeEnabled();
  });

  it.each([
    ["public_url_not_https", "They need an https address (SB_PUBLIC_URL)."],
    ["public_url_is_ip", "They need a domain name, not an IP address."],
    ["off", "Turned off with SB_PASSKEYS."],
  ])("admins also see why (%s)", async (reason, text) => {
    rows([]);
    me({ isAdmin: true }, { available: false, rpId: null, origin: null, reason });
    render(PasskeySection);
    const line = await screen.findByTestId("passkeys-off");
    expect(line).toHaveTextContent("Passkeys aren't available on this server.");
    expect(line).toHaveTextContent(text);
  });

  it("this browser cannot", async () => {
    uninstallWebAuthn();
    rows([]);
    render(PasskeySection);
    expect(await screen.findByTestId("passkeys-off")).toHaveTextContent(
      "This browser doesn't support passkeys.",
    );
  });

  it("another host name: says where they work", async () => {
    rows([]);
    me({}, { rpId: "sb.example.com", origin: "https://sb.example.com" });
    render(PasskeySection);
    expect(await screen.findByTestId("passkeys-off")).toHaveTextContent(
      "Passkeys work at https://sb.example.com. Open SoundBucket there to use them.",
    );
  });

  it("an older server without passkeys shows no section at all", async () => {
    rows([]);
    me({ passkeys: undefined });
    render(PasskeySection);
    expect(screen.queryByTestId("passkeys")).toBeNull();
  });
});
