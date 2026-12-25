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
  cacheBytes: 0,
});

const summary = (o: Record<string, unknown> = {}) => ({
  totalBytes: 1_200_000_000,
  fileCount: 3,
  budgetBytes: 4_000_000_000,
  idleDays: 7,
  links: [],
  linkCount: 0,
  truncated: false,
  ...o,
});

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(api, "adminShareCache").mockResolvedValue(summary());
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

  it("shows how much audio is cached, and drops the idle part when the rule is off", async () => {
    vi.spyOn(api, "adminShares").mockResolvedValue({ shares: [], nextCursor: null });
    render(SharesAdmin);
    const line = await screen.findByTestId("share-cache-summary");
    expect(line).toHaveTextContent(
      "Cached audio: 1.2 GB of 4.0 GB · clips not played for 7 days are removed",
    );
    cleanup();
    vi.spyOn(api, "adminShareCache").mockResolvedValue(summary({ idleDays: 0 }));
    render(SharesAdmin);
    const off = await screen.findByTestId("share-cache-summary");
    expect(off).toHaveTextContent("Cached audio: 1.2 GB of 4.0 GB");
    expect(off).not.toHaveTextContent("not played");
  });

  it("still lists the links when the cache cannot be read", async () => {
    vi.spyOn(api, "adminShares").mockResolvedValue({
      shares: [row("a", "u1", "ann")],
      nextCursor: null,
    });
    vi.spyOn(api, "adminShareCache").mockRejectedValue(new Error("boom"));
    render(SharesAdmin);
    expect(await screen.findByTestId("share-row")).toBeInTheDocument();
    expect(screen.queryByTestId("share-cache-summary")).toBeNull();
  });

  it("shows a row's cached size only when there is some", async () => {
    vi.spyOn(api, "adminShares").mockResolvedValue({
      shares: [{ ...row("a", "u1", "ann"), cacheBytes: 340_000_000 }, row("b", "u1", "ann")],
      nextCursor: null,
    });
    render(SharesAdmin);
    const rows = await screen.findAllByTestId("share-row");
    expect(rows[0]).toHaveTextContent("Cached audio: 340 MB");
    expect(rows[1]).not.toHaveTextContent("Cached audio");
    expect(
      within(rows[1] as HTMLElement).queryByRole("button", { name: /Clear cached audio/ }),
    ).toBeNull();
  });

  it("clears everything after confirming, then reloads the list and the line", async () => {
    const read = vi.spyOn(api, "adminShares").mockResolvedValue({
      shares: [{ ...row("a", "u1", "ann"), cacheBytes: 5000 }],
      nextCursor: null,
    });
    const cacheRead = vi.spyOn(api, "adminShareCache");
    const clear = vi
      .spyOn(api, "clearShareCache")
      .mockResolvedValue({ files: 2, bytes: 5_000_000, skipped: 1 });
    render(SharesAdmin);
    await fireEvent.click(await screen.findByRole("button", { name: "Clear cache" }));
    const dlg = await screen.findByRole("dialog", { name: "Clear the cached audio?" });
    expect(dlg).toHaveTextContent("Links keep working");
    expect(dlg).toHaveTextContent("rebuilt when a link is next played");
    expect(clear).not.toHaveBeenCalled();
    read.mockClear();
    cacheRead.mockClear();
    cacheRead.mockResolvedValue(summary({ totalBytes: 0, fileCount: 0 }));
    await fireEvent.click(within(dlg).getByRole("button", { name: "Clear cache" }));
    await waitFor(() => expect(clear).toHaveBeenCalledWith(undefined));
    await waitFor(() => expect(read).toHaveBeenCalled());
    await waitFor(() => expect(cacheRead).toHaveBeenCalled());
    expect(toast.items.at(-1)?.text).toBe("Cleared 2 files (5 MB). 1 in use was kept.");
    await waitFor(() =>
      expect(screen.getByTestId("share-cache-summary")).toHaveTextContent("Cached audio: 0 B of"),
    );
  });

  it("does nothing when the confirmation is cancelled, and shows a failure in the sheet", async () => {
    vi.spyOn(api, "adminShares").mockResolvedValue({ shares: [], nextCursor: null });
    const clear = vi.spyOn(api, "clearShareCache").mockRejectedValue(new Error("nope"));
    render(SharesAdmin);
    await fireEvent.click(await screen.findByRole("button", { name: "Clear cache" }));
    let dlg = await screen.findByRole("dialog", { name: "Clear the cached audio?" });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    expect(clear).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Clear cache" }));
    dlg = await screen.findByRole("dialog", { name: "Clear the cached audio?" });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Clear cache" }));
    expect(await within(dlg).findByRole("alert")).toBeInTheDocument();
  });

  it("clears one link's cached audio from its row", async () => {
    vi.spyOn(api, "adminShares").mockResolvedValue({
      shares: [{ ...row("a", "u1", "ann"), cacheBytes: 2_000_000 }],
      nextCursor: null,
    });
    const clear = vi
      .spyOn(api, "clearShareCache")
      .mockResolvedValue({ files: 1, bytes: 2_000_000, skipped: 0 });
    render(SharesAdmin);
    const rowButton = await screen.findByRole("button", { name: "Clear cached audio for Talk a" });
    // it asks first: cancelling clears nothing
    await fireEvent.click(rowButton);
    let dlg = await screen.findByRole("dialog", { name: "Clear this link's audio?" });
    expect(dlg).toHaveTextContent("Talk a");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
    expect(clear).not.toHaveBeenCalled();
    await fireEvent.click(rowButton);
    dlg = await screen.findByRole("dialog", { name: "Clear this link's audio?" });
    await fireEvent.click(within(dlg).getByRole("button", { name: "Clear audio" }));
    await waitFor(() => expect(clear).toHaveBeenCalledWith("a"));
    expect(toast.items.at(-1)?.text).toBe("Cleared 1 file (2 MB).");
  });
});
