import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));

import { ApiError, api } from "$lib/api/client";
import { sharesStore } from "$lib/shares/store.svelte";
import { toast } from "$lib/ui/toast.svelte";
import Shares from "./+page.svelte";

const LIMITS = {
  enabled: true,
  minMs: 5000,
  maxMusicMs: 60_000,
  maxSpokenMs: 300_000,
  ttlDays: 30,
  maxActive: 100,
  maxPlaylistTracks: 200,
};
const share = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  kind: "track" as const,
  targetId: `t-${id}`,
  title: `Song ${id}`,
  subtitle: "Artist",
  startMs: 30_000,
  endMs: 75_000,
  createdAt: Date.now() - 2 * 3_600_000,
  expiresAt: Date.now() + 29.5 * 86_400_000,
  state: "ready" as const,
  failure: null,
  url: `https://sb.example/s/${id}`,
  path: `/s/${id}`,
  trackCount: null,
  playCount: 3,
  lastPlayedAt: null,
  ...over,
});

beforeEach(() => {
  vi.restoreAllMocks();
  toast.items = [];
  sharesStore.reset();
});
afterEach(cleanup);

describe("My shares", () => {
  it("lists active links with kind, range, created, expiry and plays", async () => {
    vi.spyOn(api, "shares").mockResolvedValue({
      limits: LIMITS,
      shares: [share("a"), share("b", { kind: "sermon", playCount: 1, endMs: 330_000 })],
    });
    render(Shares);
    const list = await screen.findByRole("list", { name: "My shared clips" });
    const rows = within(list).getAllByTestId("share-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Song a");
    expect(rows[0]).toHaveTextContent("Song · 0:30 to 1:15 (45 seconds)");
    expect(rows[0]).toHaveTextContent("2 h ago");
    expect(rows[0]).toHaveTextContent("Expires in 29 days");
    expect(rows[0]).toHaveTextContent("3 plays");
    expect(rows[1]).toHaveTextContent("Sermon");
    expect(rows[1]).toHaveTextContent("1 play");
    expect(sharesStore.enabled).toBe(true);
  });

  it("lists a playlist link with its icon and song count instead of a time range", async () => {
    vi.spyOn(api, "shares").mockResolvedValue({
      limits: LIMITS,
      shares: [
        share("p", {
          kind: "playlist",
          title: "Road trip",
          subtitle: "12 songs",
          startMs: 0,
          endMs: 720_000,
          trackCount: 12,
        }),
      ],
    });
    render(Shares);
    const row = await screen.findByTestId("share-row");
    expect(row).toHaveTextContent("Road trip");
    expect(row).toHaveTextContent("Playlist · 12 songs");
    expect(row).not.toHaveTextContent(" to ");
    expect(within(row).getByTestId("share-playlist").querySelector("svg")).not.toBeNull();
    expect(within(row).getByRole("button", { name: /Copy link/ })).toBeInTheDocument();
  });

  it("explains the feature when there are no links", async () => {
    vi.spyOn(api, "shares").mockResolvedValue({ limits: LIMITS, shares: [] });
    render(Shares);
    const empty = await screen.findByTestId("no-shares");
    expect(empty).toHaveTextContent(
      /short part of a song, a podcast episode, an audiobook or a sermon/,
    );
    expect(empty).toHaveTextContent(/without an account/);
    expect(empty).toHaveTextContent("Share a clip");
  });

  it("says so when sharing is off", async () => {
    vi.spyOn(api, "shares").mockResolvedValue({
      limits: { ...LIMITS, enabled: false },
      shares: [],
    });
    render(Shares);
    expect(await screen.findByText("Sharing is turned off on this server.")).toBeInTheDocument();
  });

  it("copies a link, resolving a relative one against this page", async () => {
    vi.spyOn(api, "shares").mockResolvedValue({
      limits: LIMITS,
      shares: [share("a", { url: "/s/a" })],
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(Shares);
    await fireEvent.click(await screen.findByRole("button", { name: "Copy link for Song a" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${location.origin}/s/a`));
    expect(toast.items.at(-1)?.text).toBe("Link copied");
  });

  it("revokes after a confirmation and drops the row", async () => {
    vi.spyOn(api, "shares").mockResolvedValue({ limits: LIMITS, shares: [share("a"), share("b")] });
    const revoke = vi.spyOn(api, "revokeShare").mockResolvedValue(undefined);
    render(Shares);
    await fireEvent.click(await screen.findByRole("button", { name: "Revoke link for Song a" }));
    const dlg = await screen.findByRole("dialog", { name: "Revoke this link?" });
    expect(dlg).toHaveTextContent("stop working right away");
    expect(revoke).not.toHaveBeenCalled();
    await fireEvent.click(within(dlg).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("a"));
    await waitFor(() => expect(screen.queryByText("Song a")).toBeNull());
    expect(screen.getByText("Song b")).toBeInTheDocument();
    expect(toast.items.at(-1)?.text).toMatch(/no longer works/);
  });

  it("keeping it revokes nothing", async () => {
    vi.spyOn(api, "shares").mockResolvedValue({ limits: LIMITS, shares: [share("a")] });
    const revoke = vi.spyOn(api, "revokeShare").mockResolvedValue(undefined);
    render(Shares);
    await fireEvent.click(await screen.findByRole("button", { name: "Revoke link for Song a" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Keep it" }));
    expect(revoke).not.toHaveBeenCalled();
  });

  it("a failed revoke is shown in the sheet", async () => {
    vi.spyOn(api, "shares").mockResolvedValue({ limits: LIMITS, shares: [share("a")] });
    vi.spyOn(api, "revokeShare").mockRejectedValue(new ApiError({ kind: "network" }));
    render(Shares);
    await fireEvent.click(await screen.findByRole("button", { name: "Revoke link for Song a" }));
    const dlg = await screen.findByRole("dialog");
    await fireEvent.click(within(dlg).getByRole("button", { name: "Revoke" }));
    expect(await within(dlg).findByRole("alert")).toBeInTheDocument();
    expect(screen.getAllByTestId("share-row")).toHaveLength(1);
  });

  it("shows a clip that is still being cut, and one that failed", async () => {
    vi.spyOn(api, "shares").mockResolvedValue({
      limits: LIMITS,
      shares: [
        share("a", { state: "preparing" }),
        share("b", { state: "failed", failure: "too_large" }),
      ],
    });
    render(Shares);
    const rows = await screen.findAllByTestId("share-row");
    expect(rows[0]).toHaveTextContent("Preparing the clip");
    expect(rows[1]).toHaveTextContent("too large");
    expect(within(rows[1] as HTMLElement).queryByRole("button", { name: /Copy/ })).toBeNull();
  });

  it("a failed read can be retried", async () => {
    const read = vi
      .spyOn(api, "shares")
      .mockRejectedValueOnce(new ApiError({ kind: "network" }))
      .mockResolvedValue({ limits: LIMITS, shares: [share("a")] });
    render(Shares);
    await fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Song a")).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(2);
  });
});
