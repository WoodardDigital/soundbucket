import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "$lib/api/client";
import { toast } from "$lib/ui/toast.svelte";
import ConnectedApps from "./ConnectedApps.svelte";

const NOW = Date.now();
const conn = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  clientName: `App ${id}`,
  clientKind: "dynamic" as const,
  clientHost: null,
  scopes: ["library:read", "library:write"],
  createdAt: NOW - 3 * 86_400_000,
  lastUsedAt: NOW - 2 * 3_600_000,
  ...over,
});

beforeEach(() => {
  vi.restoreAllMocks();
  toast.items = [];
});
afterEach(cleanup);

describe("Connected apps", () => {
  it("lists name, scope chips and last used", async () => {
    vi.spyOn(api, "myConnections").mockResolvedValue({
      connections: [conn("a"), conn("b", { lastUsedAt: null, scopes: ["library:read"] })],
    });
    render(ConnectedApps);
    const list = await screen.findByRole("list", { name: "Connected apps" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("App a");
    expect(rows[0]).toHaveTextContent("Read library");
    expect(rows[0]).toHaveTextContent("Edit playlists");
    expect(rows[0]).toHaveTextContent("last used 2 h ago");
    expect(rows[1]).toHaveTextContent("not used yet");
  });

  it("shows the client host for metadata apps and flags self-registered ones", async () => {
    vi.spyOn(api, "myConnections").mockResolvedValue({
      connections: [conn("a", { clientKind: "metadata", clientHost: "claude.ai" }), conn("b")],
    });
    render(ConnectedApps);
    const origins = await screen.findAllByTestId("client-origin");
    expect(origins[0]).toHaveTextContent("claude.ai");
    expect(origins[1]).toHaveTextContent("Unverified app (self-registered)");
  });

  it("shows an empty state that links to the help page", async () => {
    vi.spyOn(api, "myConnections").mockResolvedValue({ connections: [] });
    render(ConnectedApps);
    expect(await screen.findByTestId("connections-empty")).toHaveTextContent(
      "No apps are connected",
    );
    expect(screen.getByRole("link", { name: "How to connect Claude" })).toHaveAttribute(
      "href",
      "/connect",
    );
  });

  it("asks before disconnecting, then removes the row", async () => {
    vi.spyOn(api, "myConnections").mockResolvedValue({ connections: [conn("a"), conn("b")] });
    const del = vi.spyOn(api, "disconnectConnection").mockResolvedValue({ ok: true });
    render(ConnectedApps);
    await fireEvent.click(await screen.findByRole("button", { name: "Disconnect App a" }));
    expect(del).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("App a will stop working");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("a"));
    await waitFor(() => expect(screen.queryByText("App a")).toBeNull());
    expect(screen.getByText("App b")).toBeInTheDocument();
    expect(toast.items.some((t) => t.text === "App a disconnected.")).toBe(true);
  });

  it("keeps the connection when the confirm is dismissed", async () => {
    vi.spyOn(api, "myConnections").mockResolvedValue({ connections: [conn("a")] });
    const del = vi.spyOn(api, "disconnectConnection").mockResolvedValue({ ok: true });
    render(ConnectedApps);
    await fireEvent.click(await screen.findByRole("button", { name: "Disconnect App a" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Keep connected" }));
    expect(del).not.toHaveBeenCalled();
    expect(screen.getByText("App a")).toBeInTheDocument();
  });

  it("shows a failure inside the sheet and keeps the row", async () => {
    vi.spyOn(api, "myConnections").mockResolvedValue({ connections: [conn("a")] });
    vi.spyOn(api, "disconnectConnection").mockRejectedValue(
      new ApiError({ kind: "http", status: 500, code: "internal" }),
    );
    render(ConnectedApps);
    await fireEvent.click(await screen.findByRole("button", { name: "Disconnect App a" }));
    const dialog = await screen.findByRole("dialog");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The server had a problem");
  });

  it("shows nothing when the server has no connections API", async () => {
    const spy = vi
      .spyOn(api, "myConnections")
      .mockRejectedValue(new ApiError({ kind: "http", status: 404, code: "not_found" }));
    const { container } = render(ConnectedApps);
    await waitFor(() => expect(spy).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText("Connected apps")).toBeNull());
    expect(container.textContent).not.toContain("Connected apps");
  });
});
