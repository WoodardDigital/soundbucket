import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  return { ...real, api: { adminUsage: vi.fn() } };
});

import { ApiError, api } from "$lib/api/client";
import BandwidthAdmin from "./BandwidthAdmin.svelte";

const a = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
afterEach(cleanup);

const src = (over = {}) => ({
  stream_proxied: 0,
  download: 0,
  podcast_proxy: 0,
  stream_estimated: 0,
  ...over,
});

const days = Array.from({ length: 30 }, (_, i) => ({
  day: new Date(Date.UTC(2026, 9, 14 + i)).toISOString().slice(0, 10),
  bytes: 0,
}));
days[29] = { day: "2026-11-12", bytes: 1_200_000_000 };
days[28] = { day: "2026-11-11", bytes: 340_000_000 };

const report = () => ({
  generatedAt: 1_700_000_000_000,
  overall: {
    today: 1_200_000_000,
    last7d: 2_500_000_000,
    last30d: 9_000_000_000,
    allTime: 42_000_000_000,
    bySource: src(),
  },
  daily: days,
  users: [
    {
      userId: "u1",
      username: "xx_dragon42_xx",
      adminLabel: "Uncle Dave",
      today: 0,
      last7d: 500_000_000,
      last30d: 3_000_000_000,
      allTime: 8_000_000_000,
      bySource: src({ download: 1_000_000_000, stream_estimated: 2_000_000_000 }),
    },
    {
      userId: "u2",
      username: "ben",
      adminLabel: null,
      today: 0,
      last7d: 0,
      last30d: 100_000_000,
      allTime: 100_000_000,
      bySource: src({ stream_proxied: 60_000_000, podcast_proxy: 40_000_000 }),
    },
  ],
});

beforeEach(() => {
  a.adminUsage.mockReset();
  a.adminUsage.mockResolvedValue(report());
});

describe("BandwidthAdmin", () => {
  it("shows the four totals with formatted bytes", async () => {
    render(BandwidthAdmin);
    const list = await screen.findByRole("list", { name: "Bandwidth totals" });
    const items = within(list).getAllByRole("listitem");
    expect(items.map((i) => i.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "Today 1.2 GB",
      "7 days 2.5 GB",
      "30 days 9.0 GB",
      "All time 42.0 GB",
    ]);
  });

  it("draws a 30-day chart with a label per day", async () => {
    render(BandwidthAdmin);
    const chart = await screen.findByRole("img", { name: /last 30 days, highest 1\.2 GB/ });
    expect(chart.querySelectorAll("rect")).toHaveLength(30);
    expect(screen.getByText("2026-11-12: 1.2 GB", { selector: "li" })).toBeInTheDocument();
    expect(screen.getByText("2026-11-11: 340 MB", { selector: "li" })).toBeInTheDocument();
    expect(chart.querySelector("title")?.textContent).toMatch(/^\d{4}-\d\d-\d\d: /);
  });

  it("lists each person with the name label, @username and the measured/estimated split", async () => {
    render(BandwidthAdmin);
    const table = await screen.findByRole("table");
    const rows = within(table).getAllByRole("row");
    const dave = rows[1] as HTMLElement;
    expect(within(dave).getByText("Uncle Dave")).toBeInTheDocument();
    expect(within(dave).getByText("@xx_dragon42_xx")).toBeInTheDocument();
    const cells = within(dave)
      .getAllByRole("cell")
      .map((c) => c.textContent);
    // 7 days, 30 days, all time, measured, estimated
    expect(cells).toEqual(["500 MB", "3.0 GB", "8.0 GB", "1.0 GB", "2.0 GB"]);
    const ben = rows[2] as HTMLElement;
    expect(within(ben).getByText("ben")).toBeInTheDocument();
    expect(within(ben).queryByText("@ben")).toBeNull();
    expect(
      within(ben)
        .getAllByRole("cell")
        .map((c) => c.textContent),
    ).toEqual(["0 B", "100 MB", "100 MB", "100 MB", "0 B"]);
  });

  it("scrolls the wide table in its own box", async () => {
    render(BandwidthAdmin);
    const box = await screen.findByRole("region", { name: "Bandwidth by person" });
    expect(box).toContainElement(screen.getByRole("table"));
  });

  it("shows the exact note", async () => {
    render(BandwidthAdmin);
    expect(
      await screen.findByText(
        "Streams played straight from your bucket are estimated from listening time; downloads, Google Drive playback and podcast proxying are measured exactly.",
      ),
    ).toBeInTheDocument();
  });

  it("says so when no one has used any bandwidth", async () => {
    a.adminUsage.mockResolvedValue({ ...report(), users: [] });
    render(BandwidthAdmin);
    expect(await screen.findByText("No bandwidth recorded yet.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows an error with a retry", async () => {
    a.adminUsage.mockRejectedValueOnce(new Error("boom"));
    render(BandwidthAdmin);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't load the bandwidth report.",
    );
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("table")).toBeInTheDocument());
  });

  it("says when the server can't be reached", async () => {
    a.adminUsage.mockRejectedValueOnce(new ApiError({ kind: "network" }));
    render(BandwidthAdmin);
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach the server.");
  });
});
