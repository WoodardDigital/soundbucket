import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "$lib/api/client";
import { toast } from "$lib/ui/toast.svelte";
import SharesAdmin from "./SharesAdmin.svelte";

const row = (id: string, userId: string, username: string) => ({
  id,
  kind: "episode" as const,
  targetId: `e-${id}`,
  title: `Talk ${id}`,
  subtitle: "The Show",
  startMs: 0,
  endMs: 60_000,
  createdAt: Date.now() - 86_400_000,
  expiresAt: Date.now() + 10 * 86_400_000,
  state: "ready" as const,
  failure: null,
  url: `https://sb.example/s/${id}`,
  path: `/s/${id}`,
  trackCount: null,
  playCount: 0,
  lastPlayedAt: null,
  userId,
  username,
});

beforeEach(() => {
  vi.restoreAllMocks();
  toast.items = [];
});
afterEach(cleanup);

describe("Admin shares", () => {
  it("lists everyone's links with the member's name", async () => {
    vi.spyOn(api, "adminShares").mockResolvedValue({
      shares: [row("a", "u1", "ann"), row("b", "u2", "bob")],
      nextCursor: null,
    });
    render(SharesAdmin);
    const list = await screen.findByRole("list", { name: "Shared clips" });
    const rows = within(list).getAllByTestId("share-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Shared by ann");
    expect(rows[1]).toHaveTextContent("Shared by bob");
    expect(rows[1]).toHaveTextContent("Podcast episode");
  });

  it("says when nobody has a link", async () => {
    vi.spyOn(api, "adminShares").mockResolvedValue({ shares: [], nextCursor: null });
    render(SharesAdmin);
    expect(await screen.findByTestId("no-shares")).toBeInTheDocument();
  });

  it("filters by member through the server", async () => {
    const read = vi.spyOn(api, "adminShares").mockResolvedValue({
      shares: [row("a", "u1", "ann"), row("b", "u2", "bob")],
      nextCursor: null,
    });
    render(SharesAdmin);
    const select = await screen.findByLabelText("Show");
    read.mockResolvedValue({ shares: [row("b", "u2", "bob")], nextCursor: null });
    await fireEvent.change(select, { target: { value: "u2" } });
    await waitFor(() => expect(read).toHaveBeenLastCalledWith({ userId: "u2" }));
    await waitFor(() => expect(screen.getAllByTestId("share-row")).toHaveLength(1));
    // the person stays in the list even though only their rows are shown now
    expect(
      within(screen.getByLabelText("Show")).getByRole("option", { name: "ann" }),
    ).toBeInTheDocument();
  });

  it("loads the next page", async () => {
    const read = vi
      .spyOn(api, "adminShares")
      .mockResolvedValueOnce({ shares: [row("a", "u1", "ann")], nextCursor: "c1" })
      .mockResolvedValueOnce({ shares: [row("b", "u1", "ann")], nextCursor: null });
    render(SharesAdmin);
    await fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    await waitFor(() => expect(screen.getAllByTestId("share-row")).toHaveLength(2));
    expect(read).toHaveBeenLastCalledWith({ cursor: "c1" });
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("revokes after confirming", async () => {
    vi.spyOn(api, "adminShares").mockResolvedValue({
      shares: [row("a", "u1", "ann")],
      nextCursor: null,
    });
    const revoke = vi.spyOn(api, "revokeShare").mockResolvedValue(undefined);
    render(SharesAdmin);
    await fireEvent.click(await screen.findByRole("button", { name: "Revoke link for Talk a" }));
    const dlg = await screen.findByRole("dialog", { name: "Revoke this link?" });
    expect(dlg).toHaveTextContent("shared by ann");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("a"));
    await waitFor(() => expect(screen.queryByText("Talk a")).toBeNull());
    expect(toast.items.at(-1)?.text).toBe("Link removed for ann.");
  });

  it("shows a playlist link with its icon and song count, not a time range", async () => {
    vi.spyOn(api, "adminShares").mockResolvedValue({
      shares: [
        {
          ...row("p", "u1", "ann"),
          kind: "playlist" as const,
          title: "Road trip",
          subtitle: "12 songs",
          endMs: 720_000,
          trackCount: 12,
        },
      ],
      nextCursor: null,
    });
    render(SharesAdmin);
    const r = await screen.findByTestId("share-row");
    expect(r).toHaveTextContent("Playlist · 12 songs");
    expect(r).not.toHaveTextContent(" to ");
    expect(within(r).getByTestId("share-playlist").querySelector("svg")).not.toBeNull();
  });

  it("draws a link kind it does not know generically instead of failing the list", async () => {
    vi.spyOn(api, "adminShares").mockResolvedValue({
      shares: [{ ...row("x", "u1", "ann"), kind: "hologram" as never }],
      nextCursor: null,
    });
    render(SharesAdmin);
    expect(await screen.findByTestId("share-row")).toHaveTextContent("Link");
  });
});
