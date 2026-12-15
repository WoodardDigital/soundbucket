import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  return {
    ...real,
    api: { libraryScans: vi.fn(), forceScanLibrary: vi.fn() },
  };
});

import { api } from "$lib/api/client";
import ScanGuardNotice from "./ScanGuardNotice.svelte";

const a = api as unknown as Record<string, ReturnType<typeof vi.fn>>;
afterEach(cleanup);
beforeEach(() => {
  a.libraryScans.mockReset();
  a.forceScanLibrary.mockReset();
});

const run = (over: Record<string, unknown>) => ({
  id: "r1",
  libraryId: "l1",
  trigger: "poll",
  full: false,
  status: "failed",
  startedAt: 1,
  finishedAt: 2,
  counts: {},
  error: null,
  warnings: [],
  ...over,
});

describe("ScanGuardNotice", () => {
  it("renders nothing for a healthy or otherwise failed scan", async () => {
    a.libraryScans.mockResolvedValue({ runs: [run({ status: "ok" })] });
    render(ScanGuardNotice, { libraryId: "l1" });
    await waitFor(() => expect(a.libraryScans).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Scan anyway" })).toBeNull();
    cleanup();
    a.libraryScans.mockResolvedValue({ runs: [run({ error: "listing failed: boom" })] });
    render(ScanGuardNotice, { libraryId: "l1" });
    await waitFor(() => expect(a.libraryScans).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: "Scan anyway" })).toBeNull();
  });

  it("explains the stop, confirms, then sends a full forced scan", async () => {
    a.libraryScans
      .mockResolvedValueOnce({
        runs: [
          run({
            error: "refusing to mark 112 of 112 files missing",
            errorCode: "missing_guard",
          }),
        ],
      })
      .mockResolvedValue({ runs: [run({ id: "r2", status: "ok", error: null })] });
    a.forceScanLibrary.mockResolvedValue({
      run: { id: "r2", status: "running" },
      alreadyRunning: false,
    });
    const onfinished = vi.fn();
    render(ScanGuardNotice, { libraryId: "l1", drive: true, onfinished });
    const btn = await screen.findByRole("button", { name: "Scan anyway" });
    expect(screen.getByText(/112 of 112 files seem to be gone at once/)).toBeTruthy();
    expect(screen.getByText(/Google Drive/)).toBeTruthy();
    await fireEvent.click(btn);
    expect(a.forceScanLibrary).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    const confirm = [...dialog.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Scan anyway",
    ) as HTMLElement;
    await fireEvent.click(confirm);
    await waitFor(() => expect(a.forceScanLibrary).toHaveBeenCalledWith("l1"));
    await waitFor(() => expect(onfinished).toHaveBeenCalled());
    expect(screen.queryByText(/files seem to be gone/)).toBeNull();
    expect(screen.getByText("Scan finished.")).toBeTruthy();
  });
});
