import { beforeEach, describe, expect, it, vi } from "vitest";

const reportClientError = vi.fn();
vi.mock("../client-errors", () => ({
  reportClientError: (...a: unknown[]) => reportClientError(...a),
}));

import { DownloadError } from "./foreground";
import { reportDownloadFailure, resetDownloadReports, watchDownloadErrors } from "./report";

beforeEach(() => {
  reportClientError.mockReset();
  resetDownloadReports();
});

describe("reportDownloadFailure", () => {
  it("reports the DownloadError kind as the reason, and 'other' for anything else", () => {
    reportDownloadFailure(new DownloadError("network", "Connection lost"), "album");
    reportDownloadFailure(new Error("DataCloneError"), "book");
    expect(reportClientError).toHaveBeenNthCalledWith(1, "download", expect.any(DownloadError), {
      target: "album",
      reason: "network",
    });
    expect(reportClientError).toHaveBeenNthCalledWith(2, "download", expect.any(Error), {
      target: "book",
      reason: "other",
    });
  });
  it("does not report quota or aborted", () => {
    reportDownloadFailure(new DownloadError("quota", "Not enough space"), "episode");
    reportDownloadFailure(new DownloadError("aborted", "Paused"), "episode");
    expect(reportClientError).not.toHaveBeenCalled();
  });
  it("reports unsupported once", () => {
    const err = new DownloadError("unsupported", "no");
    reportDownloadFailure(err, "book");
    reportDownloadFailure(err, "album");
    expect(reportClientError).toHaveBeenCalledTimes(1);
    expect(reportClientError.mock.calls[0]?.[2]).toEqual({ target: "book", reason: "unsupported" });
  });
});

describe("watchDownloadErrors", () => {
  type R = { id: string; status: string; via: string; error?: string };
  const make = () =>
    watchDownloadErrors<R>(
      (r) => r.id,
      () => "book",
    );

  it("reports once when a record moves into error", () => {
    const w = make();
    w.check([{ id: "a", status: "downloading", via: "bgfetch" }]);
    w.check([{ id: "a", status: "error", via: "bgfetch", error: "Download failed, tap to retry" }]);
    w.check([{ id: "a", status: "error", via: "bgfetch", error: "Download failed, tap to retry" }]);
    expect(reportClientError).toHaveBeenCalledTimes(1);
    expect(reportClientError.mock.calls[0]?.[0]).toBe("download");
    expect(reportClientError.mock.calls[0]?.[2]).toEqual({
      target: "book",
      via: "bgfetch",
      error: "Download failed, tap to retry",
    });
  });
  it("reports again after the record recovers and fails again", () => {
    const w = make();
    const rec = (status: string): R => ({ id: "a", status, via: "foreground", error: "x" });
    w.check([rec("queued")]);
    w.check([rec("error")]);
    w.check([rec("downloading")]);
    w.check([rec("error")]);
    expect(reportClientError).toHaveBeenCalledTimes(2);
  });
  it("does not report records that are already in error when first seen", () => {
    const w = make();
    w.check([{ id: "a", status: "error", via: "bgfetch", error: "old" }]);
    w.check([{ id: "a", status: "error", via: "bgfetch", error: "old" }]);
    expect(reportClientError).not.toHaveBeenCalled();
  });
  it("forgets everything on reset", () => {
    const w = make();
    w.check([{ id: "a", status: "downloading", via: "bgfetch" }]);
    w.reset();
    w.check([{ id: "a", status: "error", via: "bgfetch" }]);
    expect(reportClientError).not.toHaveBeenCalled();
  });
});
