import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  status: vi.fn(),
  settings: vi.fn(),
  unblock: vi.fn(),
  update: vi.fn(),
  rollback: vi.fn(),
  setCookies: vi.fn(),
  clearCookies: vi.fn(),
}));
vi.mock("$lib/youtube/api", async (orig) => ({
  ...(await orig<typeof import("$lib/youtube/api")>()),
  youtubeApi: {
    adminStatus: h.status,
    adminSettings: h.settings,
    adminUnblock: h.unblock,
    adminUpdateYtdlp: h.update,
    adminRollbackYtdlp: h.rollback,
    adminSetCookies: h.setCookies,
    adminClearCookies: h.clearCookies,
  },
}));

import { ApiError } from "$lib/api/client";
import type { YoutubeAdminStatus } from "$lib/youtube/api";
import YouTubeAdmin from "./YouTubeAdmin.svelte";

const status = (over: Partial<YoutubeAdminStatus> = {}): YoutubeAdminStatus => ({
  enabled: false,
  forceDisabled: false,
  backend: "ytdlp_local",
  availableBackends: ["ytdlp_local"],
  invidiousUrl: null,
  tosAck: null,
  backendState: { status: "ok", reason: null, blockedUntil: null, consecutive: 0 },
  problem: null,
  ytdlp: {
    version: "2026.11.01",
    path: "/data/yt-dlp",
    origin: "data",
    autoUpdate: true,
    lastUpdateAt: 1_700_000_000_000,
    lastUpdateOk: true,
    canRollback: false,
  },
  cookies: { source: "none", setAt: null },
  workers: [],
  queue: { queued: 0, leased: 0, failed: 0 },
  recentErrors: [],
  sources: [],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.status.mockResolvedValue(status());
  h.settings.mockResolvedValue(status());
  h.unblock.mockResolvedValue({});
  h.update.mockResolvedValue({ outcome: "ok" });
  h.rollback.mockResolvedValue({ outcome: "rolled_back" });
  h.setCookies.mockResolvedValue({ ok: true });
  h.clearCookies.mockResolvedValue({ ok: true });
});
afterEach(cleanup);

const enableBox = () => screen.findByLabelText(/Allow YouTube channels and playlists/);

describe("YouTube settings", () => {
  it("is off by default and shows no status", async () => {
    render(YouTubeAdmin);
    expect(await enableBox()).not.toBeChecked();
    expect(screen.queryByText("Status")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("needs the terms ticked before it can be turned on, then sends tosAck", async () => {
    render(YouTubeAdmin);
    await fireEvent.click(await enableBox());
    const save = screen.getByRole("button", { name: "Save" });
    expect(screen.getByText(/against YouTube's terms of service/)).toBeInTheDocument();
    expect(save).toBeDisabled();
    await fireEvent.click(screen.getByLabelText(/against YouTube's terms of service/));
    expect(save).toBeEnabled();
    await fireEvent.click(save);
    await waitFor(() => expect(h.settings).toHaveBeenCalled());
    expect(h.settings).toHaveBeenCalledWith({
      enabled: true,
      backend: "ytdlp_local",
      tosAck: true,
    });
  });

  it("chooses the backend and needs an address for Invidious", async () => {
    h.status.mockResolvedValue(status({ availableBackends: ["ytdlp_local", "invidious"] }));
    render(YouTubeAdmin);
    await fireEvent.click(await enableBox());
    await fireEvent.click(screen.getByLabelText(/against YouTube's terms of service/));
    await fireEvent.click(screen.getByRole("radio", { name: /Invidious/ }));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await fireEvent.input(screen.getByLabelText("Invidious address"), {
      target: { value: "https://invidious.example.com" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(h.settings).toHaveBeenCalled());
    expect(h.settings).toHaveBeenCalledWith({
      enabled: true,
      backend: "invidious",
      invidiousUrl: "https://invidious.example.com",
      tosAck: true,
    });
  });

  it("turning it off needs no acknowledgement", async () => {
    h.status.mockResolvedValue(status({ enabled: true }));
    render(YouTubeAdmin);
    await fireEvent.click(await enableBox());
    expect(screen.queryByText(/against YouTube's terms/)).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(h.settings).toHaveBeenCalledWith({ enabled: false, backend: "ytdlp_local" }),
    );
  });

  it("shows a save failure", async () => {
    h.settings.mockRejectedValue(
      new ApiError({ kind: "http", status: 400, code: "tos_ack_required" }),
    );
    render(YouTubeAdmin);
    await fireEvent.click(await enableBox());
    await fireEvent.click(screen.getByLabelText(/against YouTube's terms of service/));
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Tick the box/);
  });

  it("explains an unavailable backend", async () => {
    h.settings.mockRejectedValue(
      new ApiError({ kind: "http", status: 409, code: "youtube_backend_unavailable" }),
    );
    render(YouTubeAdmin);
    await fireEvent.click(await enableBox());
    await fireEvent.click(screen.getByLabelText(/against YouTube's terms of service/));
    await fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/isn't available on this server/);
  });

  it("says when the server has no YouTube support", async () => {
    h.status.mockRejectedValue(new ApiError({ kind: "http", status: 404, code: "not_found" }));
    render(YouTubeAdmin);
    expect(await screen.findByText(/doesn't support YouTube sources/)).toBeInTheDocument();
  });
});

describe("YouTube status", () => {
  it("shows a blocked backend with a retry", async () => {
    h.status.mockResolvedValue(
      status({
        enabled: true,
        backendState: {
          status: "blocked",
          reason: "bot_check",
          blockedUntil: Date.now() + 30 * 60_000,
          consecutive: 3,
        },
        queue: { queued: 4, leased: 1, failed: 2 },
        recentErrors: [{ code: "bot_check", count: 3, lastAt: 1 }],
      }),
    );
    render(YouTubeAdmin);
    expect(
      await screen.findByText(/Blocked\. YouTube is asking the server to prove/),
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("YouTube needs attention");
    expect(screen.getByText("4 waiting · 1 running · 2 failed")).toBeInTheDocument();
    expect(screen.getByText("3×")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Retry now" }));
    await waitFor(() => expect(h.unblock).toHaveBeenCalled());
  });

  it("flags a source that can't be listed", async () => {
    h.status.mockResolvedValue(
      status({
        enabled: true,
        sources: [
          { itemId: "p1", kind: "channel", title: "Good Show", listError: null, videos: 12 },
          {
            itemId: "p2",
            kind: "playlist",
            title: "Bad List",
            listError: "unavailable",
            videos: 0,
          },
        ],
      }),
    );
    render(YouTubeAdmin);
    expect(await screen.findByRole("link", { name: "Bad List" })).toHaveAttribute(
      "href",
      "/podcasts/p2",
    );
    expect(screen.getByText("Blocked: The video or source is unavailable.")).toBeInTheDocument();
    expect(screen.getAllByText(/Blocked:/)).toHaveLength(1);
    expect(screen.getByText("Channel · 12 videos")).toBeInTheDocument();
  });

  it("disables backends the server can't run yet", async () => {
    render(YouTubeAdmin);
    await enableBox();
    expect(screen.getByRole("radio", { name: /yt-dlp on this server/ })).toBeEnabled();
    expect(screen.getByRole("radio", { name: /Invidious/ })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /remote worker/ })).toBeDisabled();
  });

  it("shows the problem line prominently", async () => {
    h.status.mockResolvedValue(
      status({ enabled: true, problem: "YouTube is blocking this server. Add cookies." }),
    );
    render(YouTubeAdmin);
    expect(
      await screen.findByText("YouTube is blocking this server. Add cookies."),
    ).toBeInTheDocument();
  });

  it("shows the yt-dlp version with Update now and Roll back", async () => {
    h.status.mockResolvedValue(
      status({
        enabled: true,
        ytdlp: { ...status().ytdlp, canRollback: true },
      }),
    );
    render(YouTubeAdmin);
    expect(await screen.findByText(/Version 2026\.11\.01/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Update now" }));
    await waitFor(() => expect(h.update).toHaveBeenCalled());
    await fireEvent.click(screen.getByRole("button", { name: "Roll back" }));
    await waitFor(() => expect(h.rollback).toHaveBeenCalled());
  });

  it("hides Roll back when there is nothing to roll back to", async () => {
    h.status.mockResolvedValue(status({ enabled: true }));
    render(YouTubeAdmin);
    await screen.findByRole("button", { name: "Update now" });
    expect(screen.queryByRole("button", { name: "Roll back" })).toBeNull();
  });

  it("saves pasted cookies without showing them back, and removes stored ones", async () => {
    h.status.mockResolvedValue(status({ enabled: true }));
    render(YouTubeAdmin);
    const box = await screen.findByLabelText("Paste cookies.txt");
    expect(screen.getByRole("button", { name: "Save cookies" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Remove cookies" })).toBeNull();
    await fireEvent.input(box, { target: { value: "# Netscape HTTP Cookie File\nsecret" } });
    h.status.mockResolvedValue(
      status({ enabled: true, cookies: { source: "stored", setAt: 1_700_000_000_000 } }),
    );
    await fireEvent.click(screen.getByRole("button", { name: "Save cookies" }));
    await waitFor(() =>
      expect(h.setCookies).toHaveBeenCalledWith("# Netscape HTTP Cookie File\nsecret"),
    );
    expect(await screen.findByText(/Cookies stored on the server, set/)).toBeInTheDocument();
    expect(screen.getByLabelText("Paste cookies.txt")).toHaveValue("");
    expect(screen.queryByText(/secret/)).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Remove cookies" }));
    await waitFor(() => expect(h.clearCookies).toHaveBeenCalled());
  });

  it("a mounted cookies file is read-only", async () => {
    h.status.mockResolvedValue(status({ enabled: true, cookies: { source: "env", setAt: null } }));
    render(YouTubeAdmin);
    expect(await screen.findByText(/cookies file mounted on the server/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Paste cookies.txt")).toBeNull();
  });

  it("a healthy setup shows no warnings", async () => {
    h.status.mockResolvedValue(status({ enabled: true }));
    render(YouTubeAdmin);
    expect(await screen.findByText("Working")).toBeInTheDocument();
    expect(screen.queryByText("YouTube needs attention.")).toBeNull();
  });
});
