import type { ReportedSegment } from "@soundbucket/api";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ list: vi.fn(), restore: vi.fn(), del: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: {
    adminReportedSegments: h.list,
    adminRestoreSegment: h.restore,
    adminDeleteSegment: h.del,
  },
}));

import ReportedSegmentsAdmin from "./ReportedSegmentsAdmin.svelte";

const row = (over: Partial<ReportedSegment> = {}): ReportedSegment => ({
  id: "s1",
  episodeId: "e1",
  episodeTitle: "Episode One",
  showTitle: "Show A",
  startMs: 65_000,
  endMs: 95_000,
  category: "sponsor",
  source: "sponsorblock",
  confidence: 0.9,
  status: "suppressed",
  reports: 3,
  reasons: { not_an_ad: 2, wrong_place: 1 },
  updatedAt: 1,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.restore.mockResolvedValue({});
  h.del.mockResolvedValue({});
});
afterEach(cleanup);

describe("Reported segments", () => {
  it("says when there are none", async () => {
    h.list.mockResolvedValue({ segments: [] });
    render(ReportedSegmentsAdmin);
    expect(await screen.findByText("No reported segments.")).toBeInTheDocument();
  });

  it("lists suppressed and reported segments with their reasons", async () => {
    h.list.mockResolvedValue({
      segments: [row(), row({ id: "s2", status: "active", reports: 1, reasons: { other: 1 } })],
    });
    render(ReportedSegmentsAdmin);
    expect(
      await screen.findByText(/Hidden for everyone · 3 reports \(not an ad 2, wrong place 1\)/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Still active · 1 report \(other 1\)/)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Restore" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Delete" })).toHaveLength(2);
  });

  it("restores and deletes, removing the row", async () => {
    h.list.mockResolvedValue({ segments: [row(), row({ id: "s2" })] });
    render(ReportedSegmentsAdmin);
    const restore = (await screen.findAllByRole("button", { name: "Restore" }))[0] as HTMLElement;
    await fireEvent.click(restore);
    await waitFor(() => expect(h.restore).toHaveBeenCalledWith("s1"));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Delete" })).toHaveLength(1));
    await fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(h.del).toHaveBeenCalledWith("s2"));
    expect(await screen.findByText("No reported segments.")).toBeInTheDocument();
  });

  it("keeps the row when an action fails", async () => {
    h.list.mockResolvedValue({ segments: [row()] });
    h.del.mockRejectedValue(new Error("x"));
    render(ReportedSegmentsAdmin);
    await fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(h.del).toHaveBeenCalled());
    expect(screen.getByText("Episode One")).toBeInTheDocument();
  });
});
