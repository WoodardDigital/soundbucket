import type { StorageSummary } from "@soundbucket/api";
import { cleanup, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ summary: vi.fn() }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { storageSummary: h.summary },
}));

import { session } from "$lib/auth/session.svelte";
import StorageSection from "./StorageSection.svelte";

const lib = (
  id: string,
  name: string,
  bytes: number,
  kind: "book" | "music" | "podcast" = "book",
  storage: "s3" | "gdrive" = "s3",
) => ({
  id,
  name,
  kind,
  bytes,
  itemCount: 3,
  storage,
});

beforeEach(() => {
  vi.clearAllMocks();
  session.onlineFlag = true;
  session.networkFailed = false;
});
afterEach(cleanup);

const meter = (name: string) => screen.getByRole("meter", { name });

describe("Storage section", () => {
  it("shows one row per library with size and a bar proportional to the largest", async () => {
    const s: StorageSummary = {
      libraries: [lib("a", "Books", 4_000_000_000), lib("b", "Pods", 1_000_000_000, "podcast")],
      allowance: { usedBytes: 0, maxBytes: 0 },
    };
    h.summary.mockResolvedValue(s);
    render(StorageSection);
    expect(await screen.findByRole("heading", { name: "Storage" })).toBeInTheDocument();
    expect(screen.getByText("4.0 GB")).toBeInTheDocument();
    expect(screen.getByText("1.0 GB")).toBeInTheDocument();
    const books = meter("Books size");
    expect(books).toHaveAttribute("aria-valuemax", "4000000000");
    expect(books).toHaveAttribute("aria-valuenow", "4000000000");
    expect(within(books).getByText("", { selector: ".fill" })).toHaveStyle("width: 100%");
    expect(within(meter("Pods size")).getByText("", { selector: ".fill" })).toHaveStyle(
      "width: 25%",
    );
    // no allowance, not an admin: no personal row, no total
    expect(screen.queryByText("Your storage")).toBeNull();
    expect(screen.queryByText("Total")).toBeNull();
  });

  it("shows 'Your storage: X of Y' with a bar when the user has an allowance", async () => {
    h.summary.mockResolvedValue({
      libraries: [lib("a", "Books", 100)],
      allowance: { usedBytes: 2_000_000, maxBytes: 8_000_000 },
    });
    render(StorageSection);
    await screen.findByText("Your storage");
    expect(screen.getByText("2 MB of 8 MB")).toBeInTheDocument();
    const m = meter("Your storage");
    expect(m).toHaveAttribute("aria-valuemax", "8000000");
    expect(m).toHaveAttribute("aria-valuenow", "2000000");
  });

  it("shows admins a Total row and scales the bars to it", async () => {
    h.summary.mockResolvedValue({
      libraries: [lib("a", "Books", 3_000_000), lib("b", "Music", 1_000_000, "music")],
      allowance: null,
      totalBytes: 4_000_000,
    });
    render(StorageSection);
    await screen.findByText("Total");
    expect(screen.getByText("4 MB")).toBeInTheDocument();
    expect(meter("Total storage")).toHaveAttribute("aria-valuemax", "4000000");
    expect(within(meter("Books size")).getByText("", { selector: ".fill" })).toHaveStyle(
      "width: 75%",
    );
    expect(screen.queryByText("Your storage")).toBeNull();
  });

  it("renders nothing when there is nothing to show, and a short note when loading fails", async () => {
    h.summary.mockResolvedValue({ libraries: [], allowance: null });
    const { container } = render(StorageSection);
    await vi.waitFor(() => expect(h.summary).toHaveBeenCalled());
    expect(container.querySelector("[data-testid=storage-section]")).toBeNull();
    cleanup();
    h.summary.mockRejectedValue(new Error("x"));
    render(StorageSection);
    expect(await screen.findByText("Couldn't load storage sizes.")).toBeInTheDocument();
  });

  it("leaves out libraries that use no storage, and hides the section when none do", async () => {
    h.summary.mockResolvedValue({
      libraries: [lib("a", "Books", 3_000_000), lib("p", "Podcasts", 0, "podcast")],
      allowance: null,
    });
    render(StorageSection);
    expect(await screen.findByRole("meter", { name: "Books size" })).toBeInTheDocument();
    expect(screen.queryByText("Podcasts")).toBeNull();
    cleanup();
    h.summary.mockResolvedValue({
      libraries: [lib("p", "Podcasts", 0, "podcast")],
      allowance: null,
    });
    const { container } = render(StorageSection);
    await vi.waitFor(() => expect(h.summary).toHaveBeenCalledTimes(2));
    expect(container.querySelector("[data-testid=storage-section]")).toBeNull();
  });

  it("keeps a plain list (no group headings) when everything is in S3", async () => {
    h.summary.mockResolvedValue({
      libraries: [lib("a", "Books", 3_000_000), lib("b", "Music", 1_000_000, "music")],
      allowance: null,
      totalBytes: 4_000_000,
      totalsByStorage: { s3: 4_000_000, gdrive: 0 },
    });
    render(StorageSection);
    await screen.findByText("Total");
    expect(screen.queryByTestId("storage-group-s3")).toBeNull();
    expect(screen.queryByText("S3 storage total")).toBeNull();
  });

  it("groups S3 and Google Drive libraries with a subtotal each, then the overall total", async () => {
    h.summary.mockResolvedValue({
      libraries: [
        lib("a", "Audiobooks", 3_000_000),
        lib("b", "Music", 1_000_000, "music"),
        lib("c", "Shared books", 2_000_000, "book", "gdrive"),
      ],
      allowance: null,
      totalBytes: 6_000_000,
      totalsByStorage: { s3: 4_000_000, gdrive: 2_000_000 },
    });
    render(StorageSection);
    const s3 = await screen.findByTestId("storage-group-s3");
    const drive = screen.getByTestId("storage-group-gdrive");
    expect(s3).toHaveTextContent("S3 storage");
    expect(drive).toHaveTextContent("Google Drive");
    // Order: S3 heading, its libraries, its subtotal, then Drive, then the overall total.
    const names = [...document.querySelectorAll(".rows > li")].map((li) =>
      li.classList.contains("group")
        ? `#${li.textContent?.trim()}`
        : li.querySelector(".name")?.textContent?.trim(),
    );
    expect(names).toEqual([
      "#S3 storage",
      "Audiobooks",
      "Music",
      "S3 storage total",
      "#Google Drive",
      "Shared books",
      "Google Drive total",
      "Overall total",
    ]);
    expect(meter("S3 storage total")).toHaveAttribute("aria-valuenow", "4000000");
    expect(meter("Google Drive total")).toHaveAttribute("aria-valuenow", "2000000");
    expect(meter("Total storage")).toHaveAttribute("aria-valuenow", "6000000");
  });

  it("gives non-admins subtotals from the libraries they can see", async () => {
    h.summary.mockResolvedValue({
      libraries: [
        lib("a", "Audiobooks", 3_000_000),
        lib("c", "Drive books", 500_000, "book", "gdrive"),
      ],
      allowance: { usedBytes: 0, maxBytes: 0 },
    });
    render(StorageSection);
    await screen.findByTestId("storage-group-gdrive");
    expect(meter("S3 storage total")).toHaveAttribute("aria-valuenow", "3000000");
    expect(meter("Google Drive total")).toHaveAttribute("aria-valuenow", "500000");
    expect(screen.queryByText("Overall total")).toBeNull();
  });
});
