import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const goto = vi.fn();
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => goto(...a) }));
vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  return {
    ...real,
    api: {
      logout: vi.fn(),
      changePassword: vi.fn(),
      recoveryCodes: vi.fn(),
      totpDisable: vi.fn(),
      sessions: vi.fn(),
      revokeSession: vi.fn(),
      me: vi.fn(),
      storageSummary: vi.fn(async () => ({ libraries: [], allowance: null })),
    },
  };
});
vi.mock("$lib/auth/RecoveryCodes.svelte", async () => ({
  default: (await import("$lib/testing/recovery-stub.svelte")).default,
}));
vi.mock("$lib/player/engine.svelte", () => ({ player: { unload: vi.fn() } }));

import { ApiError, api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { downloads } from "$lib/offline/downloads.svelte";
import { player } from "$lib/player/engine.svelte";
import Library from "./+page.svelte";
import Account from "./account/+page.svelte";
import Redirect from "./admin/+page.svelte";
import Downloads from "./downloads/+page.svelte";

const a = api as unknown as Record<string, ReturnType<typeof vi.fn>>;

function rec(over: Record<string, unknown>) {
  return {
    userId: "u",
    itemId: "i1",
    status: "downloading",
    via: "foreground",
    files: [],
    detail: { title: "Dracula", coverHash: null },
    bytesTotal: 1000,
    addedAt: 0,
    ...over,
  };
}

function setDownloads(records: unknown[], extra: Record<string, unknown> = {}) {
  const d = downloads as unknown as Record<string, unknown>;
  d.records = records;
  d.refreshStorage = vi.fn();
  d.statusOf = (id: string) =>
    (records as { itemId: string; status: string }[]).find((r) => r.itemId === id)?.status;
  d.progressOf = () => ({ bytesDone: 500, bytesTotal: 1000, pct: 50 });
  d.pause = vi.fn();
  d.resume = vi.fn();
  d.cancel = vi.fn();
  d.remove = vi.fn();
  d.removeAll = vi.fn();
  d.setWifiOnly = vi.fn();
  Object.assign(d, extra);
}

beforeEach(() => {
  vi.clearAllMocks();
  a.sessions.mockResolvedValue({ sessions: [] });
});
afterEach(cleanup);

describe("Library", () => {
  it("shows rows, role line and signs out", async () => {
    session.me = { isAdmin: false, libraries: [{ role: "library_admin" }] } as never;
    a.logout.mockRejectedValue(new Error("x"));
    const clear = vi.spyOn(session, "clear");
    const reset = vi.spyOn(downloads, "reset").mockImplementation(() => {});
    render(Library);
    expect(screen.getByTestId("role-label")).toHaveTextContent("Library admin");
    expect(screen.getByText(/manage the libraries granted/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Account & security/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Playlists/ })).toHaveAttribute(
      "href",
      "/music?tab=playlists",
    );
    expect(screen.getByText("Your playlists")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: /Sign out/ }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/login"));
    expect(clear).toHaveBeenCalled();
    expect(player.unload).toHaveBeenCalled();
    expect(reset).toHaveBeenCalled();
  });
});

describe("Library: admin tools live in the Admin tab", () => {
  it("admins get a pointer to the Admin tab and no admin rows or Libraries section", () => {
    session.me = {
      id: "root",
      isAdmin: true,
      libraries: [{ id: "l1", role: "library_admin" }],
      uploads: { available: false },
    } as never;
    render(Library);
    expect(screen.getByTestId("role-label")).toHaveTextContent("Admin");
    expect(screen.getByText("Admin tools are in the Admin tab.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Admin/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Users and invites/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Libraries" })).toBeNull();
    expect(screen.queryByText("Libraries")).toBeNull();
    expect(screen.getByRole("link", { name: /Account & security/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Sign out/ })).toBeInTheDocument();
  });
});

describe("Old /library/admin link", () => {
  it("replaces itself with /admin, so back does not return to the old URL", async () => {
    render(Redirect);
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/admin", { replaceState: true }));
  });
});

describe("Library tab Upload row matrix", () => {
  const lib = (id: string, canUpload: boolean, kind = "book", role = "listener") => ({
    id,
    name: id,
    kind,
    role,
    canDownload: true,
    canUpload,
    owned: false,
  });
  const uploads = (over = {}) => ({
    available: true,
    unavailableReason: null,
    canCreateLibraries: false,
    createUnavailableReason: "no_allowance",
    chunkBytes: 1,
    maxFileBytes: 1,
    maxFiles: 1,
    ...over,
  });
  const show = (me: Record<string, unknown>) => {
    session.me = { id: "x", username: "x", isAdmin: false, libraries: [], ...me } as never;
    render(Library);
  };
  const row = () => screen.queryByRole("link", { name: /^Upload/ });

  it("admin: Add files to any library", () => {
    show({ isAdmin: true, libraries: [lib("c", false)], uploads: uploads() });
    expect(row()).toHaveAttribute("href", "/library/upload");
    expect(row()).toHaveTextContent("Add files to any library");
  });

  it("library admin and listener with can upload: Add files to your libraries", () => {
    show({ libraries: [lib("c", true, "book", "library_admin")], uploads: uploads() });
    expect(row()).toHaveTextContent("Add files to your libraries");
    cleanup();
    show({ libraries: [lib("c", true)], uploads: uploads() });
    expect(row()).toHaveTextContent("Add files to your libraries");
  });

  it("listener without can upload and no create right: no row", () => {
    show({ libraries: [lib("c", false)], uploads: uploads() });
    expect(row()).toBeNull();
  });

  it("owner with a library allowance but nothing to upload to yet: row", () => {
    show({
      libraries: [],
      uploads: uploads({ canCreateLibraries: true, createUnavailableReason: null }),
    });
    expect(row()).not.toBeNull();
  });

  it("podcast-only upload rights show nothing", () => {
    show({ libraries: [lib("p", true, "podcast")], uploads: uploads() });
    expect(row()).toBeNull();
  });

  it("older server without upload info: no row", () => {
    show({ libraries: [lib("c", true)] });
    expect(row()).toBeNull();
  });

  it("read-only: hidden for non-admins, 'Turned off' for admins", () => {
    const off = uploads({ available: false, unavailableReason: "read_only" });
    show({ libraries: [lib("c", true)], uploads: off });
    expect(row()).toBeNull();
    cleanup();
    show({ isAdmin: true, libraries: [lib("c", true)], uploads: off });
    expect(row()).toHaveTextContent("Turned off: storage is read-only");
    expect(row()).toHaveAttribute("href", "/library/upload");
  });

  it("changes the role notes", () => {
    show({ libraries: [lib("c", true, "book", "library_admin")], uploads: uploads() });
    expect(
      screen.getByText(
        "Library admins can upload (within their storage allowance) and manage the libraries granted to them.",
      ),
    ).toBeInTheDocument();
    cleanup();
    show({ libraries: [lib("c", false)], uploads: uploads() });
    expect(
      screen.getByText("Listeners can play and download. Ask an admin if you need to add media."),
    ).toBeInTheDocument();
  });
});

describe("Downloads", () => {
  it("splits sections, tags and buttons by path", async () => {
    setDownloads(
      [
        rec({
          itemId: "bg",
          via: "bgfetch",
          detail: { title: "Background Book", coverHash: null },
        }),
        rec({
          itemId: "fg",
          via: "foreground",
          detail: { title: "Foreground Book", coverHash: null },
        }),
        rec({
          itemId: "er",
          status: "error",
          error: "Connection lost",
          detail: { title: "Broken", coverHash: null },
        }),
        rec({ itemId: "ok", status: "complete", detail: { title: "Done Book", coverHash: null } }),
      ],
      { bgSupported: true, persisted: true },
    );
    render(Downloads);
    expect(screen.getByRole("heading", { name: "Downloading" })).toBeInTheDocument();
    expect(screen.getByText("In background")).toBeInTheDocument();
    expect(screen.getAllByText("In app")).toHaveLength(2);
    expect(screen.getByLabelText("Cancel download of Background Book")).toBeInTheDocument();
    expect(screen.queryByLabelText("Pause download of Background Book")).toBeNull();
    expect(screen.getByLabelText("Pause download of Foreground Book")).toBeInTheDocument();
    expect(screen.getByText("Connection lost")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(downloads.resume).toHaveBeenCalledWith("er");
    expect(screen.getByText(/Downloads continue in the background\./)).toBeInTheDocument();
    expect(screen.getByText("Storage protected")).toBeInTheDocument();
    // Audiobooks section with confirmed remove
    await fireEvent.click(screen.getByLabelText("Remove download of Done Book"));
    expect(downloads.remove).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(downloads.remove).toHaveBeenCalledWith("ok");
  });

  it("uses foreground wording, toggles Wi-Fi, shows empty state", async () => {
    setDownloads([], { bgSupported: false, persisted: false, wifiOnly: true });
    render(Downloads);
    expect(screen.getByText(/Downloads continue while SoundBucket is open\./)).toBeInTheDocument();
    expect(screen.getByText("Storage may be cleared by the browser")).toBeInTheDocument();
    expect(screen.getByText(/Nothing is downloaded/)).toBeInTheDocument();
    const sw = screen.getByRole("switch", { name: "Download over Wi-Fi only" });
    expect(sw).toHaveAttribute("aria-checked", "true");
    await fireEvent.click(sw);
    expect(downloads.setWifiOnly).toHaveBeenCalledWith(false);
  });
});

describe("Account", () => {
  beforeEach(() => {
    session.me = { totpEnabled: true } as never;
    vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
  });

  it("regenerate asks for the password then shows the codes", async () => {
    a.recoveryCodes.mockResolvedValue({ recoveryCodes: ["aaaa-bbbb", "cccc-dddd"] });
    render(Account);
    await fireEvent.click(screen.getByRole("button", { name: "Regenerate recovery codes" }));
    await fireEvent.input(screen.getByLabelText("Current password", { selector: "#sheet-pw" }), {
      target: { value: "hunter2hunter2" },
    });
    await fireEvent.input(screen.getByLabelText("Authenticator code"), {
      target: { value: "123 456" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Generate codes" }));
    await waitFor(() => expect(a.recoveryCodes).toHaveBeenCalledWith("hunter2hunter2", "123456"));
    expect(await screen.findByText("aaaa-bbbb")).toBeInTheDocument();
  });

  it("handles 403 totp_required on disable", async () => {
    a.totpDisable.mockRejectedValue(
      new ApiError({ kind: "http", status: 403, code: "totp_required" }),
    );
    render(Account);
    await fireEvent.click(screen.getByRole("button", { name: "Disable 2FA" }));
    await fireEvent.input(screen.getByLabelText("Current password", { selector: "#sheet-pw" }), {
      target: { value: "pw" },
    });
    await fireEvent.input(screen.getByLabelText("Authenticator code"), {
      target: { value: "123 456" },
    });
    await fireEvent.click(
      screen.getAllByRole("button", { name: "Disable 2FA" }).at(-1) as HTMLElement,
    );
    await waitFor(() => expect(a.totpDisable).toHaveBeenCalledWith("pw", "123456"));
    expect(await screen.findByText(/requires two-factor/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Disable 2FA" })).toBeNull();
  });

  it("shows a wrong-password message in the sheet", async () => {
    a.recoveryCodes.mockRejectedValue(
      new ApiError({ kind: "http", status: 403, code: "invalid_credentials" }),
    );
    render(Account);
    await fireEvent.click(screen.getByRole("button", { name: "Regenerate recovery codes" }));
    await fireEvent.input(screen.getByLabelText("Current password", { selector: "#sheet-pw" }), {
      target: { value: "x" },
    });
    await fireEvent.input(screen.getByLabelText("Authenticator code"), {
      target: { value: "123456" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Generate codes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Wrong password");
  });

  it("says when the authenticator code is wrong", async () => {
    a.recoveryCodes.mockRejectedValue(
      new ApiError({ kind: "http", status: 403, code: "invalid_code" }),
    );
    render(Account);
    await fireEvent.click(screen.getByRole("button", { name: "Regenerate recovery codes" }));
    await fireEvent.input(screen.getByLabelText("Current password", { selector: "#sheet-pw" }), {
      target: { value: "pw" },
    });
    await fireEvent.input(screen.getByLabelText("Authenticator code"), {
      target: { value: "000000" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Generate codes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("That code isn't right");
  });

  it("asks for the code when the server answers step_up_required", async () => {
    a.recoveryCodes.mockRejectedValue(
      new ApiError({ kind: "http", status: 403, code: "step_up_required" }),
    );
    render(Account);
    await fireEvent.click(screen.getByRole("button", { name: "Regenerate recovery codes" }));
    await fireEvent.input(screen.getByLabelText("Current password", { selector: "#sheet-pw" }), {
      target: { value: "pw" },
    });
    await fireEvent.input(screen.getByLabelText("Authenticator code"), {
      target: { value: "111111" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Generate codes" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Enter a code from your authenticator",
    );
    expect(screen.getByLabelText("Authenticator code")).toBeInTheDocument();
  });

  it("marks this device and revokes another", async () => {
    const base = {
      kind: "web",
      userAgent: null,
      ip: null,
      createdAt: 0,
      lastSeenAt: Date.now(),
      idleExpiresAt: 0,
      absoluteExpiresAt: 0,
    };
    a.sessions
      .mockResolvedValueOnce({
        sessions: [
          { ...base, id: "s1", deviceName: "This phone", current: true },
          { ...base, id: "s2", deviceName: "Firefox on Linux", current: false },
        ],
      })
      .mockResolvedValueOnce({
        sessions: [{ ...base, id: "s1", deviceName: "This phone", current: true }],
      });
    a.revokeSession.mockResolvedValue({ ok: true });
    render(Account);
    expect(await screen.findByText("This device")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Revoke session: Firefox on Linux" }));
    await waitFor(() => expect(a.revokeSession).toHaveBeenCalledWith("s2"));
    expect(await screen.findByText("No other sessions are signed in.")).toBeInTheDocument();
  });
});
