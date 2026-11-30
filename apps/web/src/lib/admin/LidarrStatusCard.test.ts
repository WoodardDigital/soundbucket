import type { AdminLidarrStatus } from "@soundbucket/api";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ adminLidarr: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: h,
}));

import { requestsStore } from "$lib/requests/store.svelte";
import LidarrStatusCard from "./LidarrStatusCard.svelte";

const ok: AdminLidarrStatus = {
  configured: true,
  reachable: true,
  version: "2.9.1",
  rootFolderOk: true,
  qualityProfile: { name: "Lossless", ok: true },
  metadataProfile: { name: null, ok: true },
  lastWebhook: { at: Date.now() - 2 * 60_000, event: "Grab" },
  webhookEnabled: true,
  openRequests: 3,
  pendingApproval: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  requestsStore.reset();
});
afterEach(cleanup);

describe("LidarrStatusCard", () => {
  it("shows a healthy setup", async () => {
    h.adminLidarr.mockResolvedValue(ok);
    render(LidarrStatusCard);
    expect(await screen.findByText("Connected · version 2.9.1")).toBeInTheDocument();
    expect(screen.getByText("Matches Lidarr's root folder")).toBeInTheDocument();
    expect(screen.getByText("Lossless")).toBeInTheDocument();
    expect(screen.getByText("Last message: Grab · 2 min ago")).toBeInTheDocument();
    expect(screen.getByText("3 open requests")).toBeInTheDocument();
    expect(screen.getByText("1 waiting for approval")).toBeInTheDocument();
    expect(document.querySelector(".fix")).toBeNull();
  });

  it("explains a rejected key", async () => {
    h.adminLidarr.mockResolvedValue({
      ...ok,
      reachable: false,
      version: null,
      error: "lidarr_auth",
    });
    render(LidarrStatusCard);
    expect(await screen.findByText("Not reachable")).toBeInTheDocument();
    expect(screen.getByText(/turned the API key down/)).toBeInTheDocument();
  });

  it("explains an unreachable Lidarr", async () => {
    h.adminLidarr.mockResolvedValue({ ...ok, reachable: false, error: "lidarr_unavailable" });
    render(LidarrStatusCard);
    expect(await screen.findByText(/Can't reach Lidarr/)).toBeInTheDocument();
  });

  it("explains a root folder mismatch and a missing profile", async () => {
    h.adminLidarr.mockResolvedValue({
      ...ok,
      rootFolderOk: false,
      qualityProfile: { name: "Nope", ok: false },
    });
    render(LidarrStatusCard);
    expect(await screen.findByText("Doesn't match")).toBeInTheDocument();
    expect(screen.getByText(/isn't one of Lidarr's root folders/)).toBeInTheDocument();
    expect(screen.getByText('"Nope" not found')).toBeInTheDocument();
  });

  it("explains when no message has arrived from Lidarr yet", async () => {
    h.adminLidarr.mockResolvedValue({ ...ok, lastWebhook: null });
    render(LidarrStatusCard);
    expect(await screen.findByText("No message from Lidarr yet")).toBeInTheDocument();
    expect(screen.getByText(/press Test/)).toBeInTheDocument();
  });

  it("explains when instant pickup is off", async () => {
    h.adminLidarr.mockResolvedValue({ ...ok, webhookEnabled: false, lastWebhook: null });
    render(LidarrStatusCard);
    expect(await screen.findByText("Off")).toBeInTheDocument();
    expect(screen.getByText(/next scheduled scan/)).toBeInTheDocument();
  });

  it("says when Lidarr isn't set up", async () => {
    h.adminLidarr.mockResolvedValue({ ...ok, configured: false, reachable: false });
    render(LidarrStatusCard);
    expect(await screen.findByText(/Lidarr isn't set up on this server/)).toBeInTheDocument();
  });

  it("shows an error and checks again on request", async () => {
    h.adminLidarr.mockRejectedValueOnce(new Error("x"));
    h.adminLidarr.mockResolvedValueOnce(ok);
    render(LidarrStatusCard);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't read Lidarr's status.");
    await fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.getByText("Connected · version 2.9.1")).toBeInTheDocument());
  });
});
