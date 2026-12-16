import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "$lib/api/client";
import { toast } from "$lib/ui/toast.svelte";
import ConnectionsAdmin from "./ConnectionsAdmin.svelte";

const NOW = Date.now();
const conn = (
  id: string,
  userId: string,
  username: string,
  over: Record<string, unknown> = {},
) => ({
  id,
  userId,
  username,
  clientName: `App ${id}`,
  clientKind: "dynamic" as const,
  clientHost: null,
  scopes: ["library:read", "admin:read"],
  createdAt: NOW - 86_400_000,
  lastUsedAt: null,
  ...over,
});
const two = () => ({
  connections: [conn("c1", "u1", "ann"), conn("c2", "u2", "bob"), conn("c3", "u1", "ann")],
});

beforeEach(() => {
  vi.restoreAllMocks();
  toast.items = [];
});
afterEach(cleanup);

describe("Admin connections", () => {
  it("lists everyone's connections with the person and scopes", async () => {
    vi.spyOn(api, "adminConnections").mockResolvedValue(two());
    render(ConnectionsAdmin);
    const list = await screen.findByRole("list", { name: "Connections" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent("App c2");
    expect(rows[1]).toHaveTextContent("bob");
    expect(rows[1]).toHaveTextContent("Admin: read");
    expect(rows[1]).toHaveTextContent("not used yet");
  });

  it("filters by user", async () => {
    vi.spyOn(api, "adminConnections").mockResolvedValue(two());
    render(ConnectionsAdmin);
    await screen.findByRole("list", { name: "Connections" });
    await fireEvent.change(screen.getByLabelText("Show"), { target: { value: "u2" } });
    const rows = within(screen.getByRole("list", { name: "Connections" })).getAllByRole("listitem");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("bob");
  });

  it("revokes after a confirm", async () => {
    vi.spyOn(api, "adminConnections").mockResolvedValue(two());
    const del = vi.spyOn(api, "adminRevokeConnection").mockResolvedValue({ ok: true });
    render(ConnectionsAdmin);
    await fireEvent.click(await screen.findByRole("button", { name: "Disconnect App c2 for bob" }));
    expect(del).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("App c2 will stop working for bob");
    await fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(del).toHaveBeenCalledWith("c2"));
    await waitFor(() => expect(screen.queryByText("App c2")).toBeNull());
    expect(screen.getByText("App c1")).toBeInTheDocument();
  });

  it("shows an empty note", async () => {
    vi.spyOn(api, "adminConnections").mockResolvedValue({ connections: [] });
    render(ConnectionsAdmin);
    expect(await screen.findByTestId("no-connections")).toHaveTextContent("Nobody has connected");
  });

  it("says so when assistants are turned off", async () => {
    vi.spyOn(api, "adminConnections").mockRejectedValue(
      new ApiError({ kind: "http", status: 404, code: "not_found" }),
    );
    render(ConnectionsAdmin);
    expect(await screen.findByText(/turned off on this server/)).toBeInTheDocument();
  });

  it("offers a retry after a failure", async () => {
    const spy = vi
      .spyOn(api, "adminConnections")
      .mockRejectedValueOnce(new ApiError({ kind: "http", status: 500, code: "internal" }))
      .mockResolvedValueOnce(two());
    render(ConnectionsAdmin);
    expect(await screen.findByRole("alert")).toHaveTextContent("The server had a problem");
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("list", { name: "Connections" });
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
