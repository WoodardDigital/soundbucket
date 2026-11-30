import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  driveStatus: vi.fn(),
  driveConnections: vi.fn(),
  driveRenameConnection: vi.fn(),
  driveDisconnect: vi.fn(),
  goto: vi.fn(),
}));

vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: {
    driveStatus: h.driveStatus,
    driveConnections: h.driveConnections,
    driveRenameConnection: h.driveRenameConnection,
    driveDisconnect: h.driveDisconnect,
  },
}));
vi.mock("$app/navigation", () => ({ goto: h.goto }));

import { session } from "$lib/auth/session.svelte";
import { toast } from "$lib/ui/toast.svelte";
import Page from "./+page.svelte";

function conn(over: Record<string, unknown> = {}) {
  return {
    id: "c1",
    mode: "server",
    label: "Quick connect",
    scopeLevel: "read",
    status: "connected",
    statusDetail: null,
    accountEmail: null,
    saEmail: null,
    connectedAt: 1,
    lastOkAt: null,
    libraries: [],
    owner: { id: "u1", username: "alice" },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  toast.items = [];
  session.me = null;
  h.driveStatus.mockResolvedValue({ enabled: true, canConnect: true });
  h.driveConnections.mockResolvedValue([conn()]);
});
afterEach(cleanup);

describe("drive connections page", () => {
  it("shows the service account email and links the libraries using a connection", async () => {
    h.driveConnections.mockResolvedValue([
      conn({
        id: "s1",
        mode: "service_account",
        label: "Robot A",
        saEmail: "robot@proj.iam.gserviceaccount.com",
        libraries: [
          { id: "l1", name: "Books" },
          { id: "l2", name: "Music" },
        ],
      }),
    ]);
    render(Page);
    expect(await screen.findByText("Robot A")).toBeInTheDocument();
    expect(screen.getByText("robot@proj.iam.gserviceaccount.com")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Books" })).toHaveAttribute(
      "href",
      "/library/drive/l1",
    );
    expect(screen.getByRole("link", { name: "Music" })).toHaveAttribute(
      "href",
      "/library/drive/l2",
    );
  });

  it("renames inline and shows the new label", async () => {
    h.driveRenameConnection.mockResolvedValue(conn({ label: "Spare" }));
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Rename Quick connect" }));
    const input = screen.getByRole("textbox", { name: "Connection name" });
    await waitFor(() => expect(input).toHaveFocus());
    await fireEvent.input(input, { target: { value: "  Spare " } });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(h.driveRenameConnection).toHaveBeenCalledWith("c1", "Spare");
    expect(await screen.findByText("Spare")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("asks before removing, then disconnects and drops the card", async () => {
    h.driveDisconnect.mockResolvedValue({
      revoked: true,
      affectedLibraries: [],
      affectedGrantees: [],
    });
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Remove Quick connect" }));
    expect(h.driveDisconnect).not.toHaveBeenCalled();
    const dlg = await screen.findByRole("dialog");
    expect(
      within(dlg).getByText(/SoundBucket asks Google to revoke its access/),
    ).toBeInTheDocument();
    h.driveConnections.mockResolvedValue([]);
    await fireEvent.click(within(dlg).getByRole("button", { name: "Remove" }));
    expect(h.driveDisconnect).toHaveBeenCalledWith("c1");
    await waitFor(() => expect(screen.queryByText("Quick connect")).toBeNull());
    expect(toast.items.at(-1)?.text).toBe("Removed. Google was asked to revoke access.");
  });

  it("names the libraries in the remove warning and can be cancelled", async () => {
    h.driveConnections.mockResolvedValue([conn({ libraries: [{ id: "l1", name: "Books" }] })]);
    render(Page);
    await fireEvent.click(await screen.findByRole("button", { name: "Remove Quick connect" }));
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText(/Books/)).toBeInTheDocument();
    expect(within(dlg).getByText(/Disconnected/)).toBeInTheDocument();
    await fireEvent.click(within(dlg).getByRole("button", { name: "Keep connection" }));
    expect(h.driveDisconnect).not.toHaveBeenCalled();
  });

  it("shows the owner on each card; an admin gets a second section with other users' connections", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: a partial session is enough for the page
    session.me = { id: "u1", isAdmin: true, libraries: [] } as any;
    h.driveConnections.mockResolvedValue([
      conn({ id: "c1", label: "Mine" }),
      conn({ id: "c2", label: "Bob's", owner: { id: "u2", username: "bob" } }),
    ]);
    render(Page);
    expect(
      await screen.findByRole("heading", { name: "Other users' connections" }),
    ).toBeInTheDocument();
    expect(h.driveConnections).toHaveBeenCalledWith(true);
    const other = screen.getByRole("list", { name: "Other users' connections" });
    expect(within(other).getByText("Bob's")).toBeInTheDocument();
    expect(within(other).getByText("Owner: bob")).toBeInTheDocument();
    expect(within(other).getByRole("button", { name: "Remove Bob's" })).toBeInTheDocument();
    expect(screen.getByText("Owner: You")).toBeInTheDocument();
  });

  it("a non-admin sees no second section and asks only for their own list", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: a partial session is enough for the page
    session.me = { id: "u1", isAdmin: false, libraries: [] } as any;
    render(Page);
    await screen.findByText("Quick connect");
    expect(h.driveConnections).toHaveBeenCalledWith(false);
    expect(screen.queryByRole("heading", { name: "Other users' connections" })).toBeNull();
  });
});
