import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildReport,
  DEDUPE_MS,
  describeError,
  MAX_REPORTS_PER_PAGE_LOAD,
  reportClientError,
  resetClientErrors,
  shouldIgnoreWindowError,
} from "./client-errors";

vi.mock("$app/env", () => ({ version: "test-version" }));

const fetchMock = vi.fn();

function setOnline(online: boolean): void {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(online);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
  setOnline(true);
  resetClientErrors();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sentBody = (i = 0) => JSON.parse(fetchMock.mock.calls[i]?.[1]?.body as string);

describe("describeError", () => {
  it("formats an Error as name: message and keeps the stack", () => {
    const e = new TypeError("nope");
    const d = describeError(e);
    expect(d.message).toBe("TypeError: nope");
    expect(d.stack).toContain("TypeError");
  });
  it("formats a DOMException", () => {
    const d = describeError(new DOMException("could not be cloned", "DataCloneError"));
    expect(d.message).toBe("DataCloneError: could not be cloned");
  });
  it("uses String() for anything else", () => {
    expect(describeError("plain text")).toEqual({ message: "plain text" });
    expect(describeError(42).message).toBe("42");
    expect(describeError(null).message).toBe("null");
    expect(describeError(undefined).message).toBe("undefined");
  });
  it("survives values that cannot be printed", () => {
    expect(describeError(Object.create(null)).message).toBe("unprintable error");
  });
  it("truncates the message to 500 and the stack to 4000", () => {
    const e = new Error("m".repeat(900));
    e.stack = "s".repeat(9000);
    const d = describeError(e);
    expect(d.message).toHaveLength(500);
    expect(d.stack).toHaveLength(4000);
  });
  it("never produces an empty message", () => {
    expect(describeError("").message).toBe("unknown error");
  });
});

describe("buildReport", () => {
  it("fills in page path and app version, and fits the context to the server's limits", () => {
    window.history.pushState({}, "", "/albums/abc?token=secret#frag");
    const r = buildReport("download", new Error("x"), {
      long: "v".repeat(500),
      ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i])),
    });
    expect(r.page).toBe("/albums/abc");
    expect(r.appVersion).toBe("test-version");
    expect(Object.keys(r.context ?? {})).toHaveLength(12);
    expect(r.context?.long).toHaveLength(200);
  });
});

describe("reportClientError", () => {
  it("POSTs JSON with keepalive, same-origin credentials and the client header", () => {
    reportClientError("download", new Error("boom"), { target: "album", reason: "other" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/client-errors");
    expect(init).toMatchObject({
      method: "POST",
      keepalive: true,
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-SoundBucket-Client": "web" },
    });
    expect(sentBody()).toMatchObject({
      kind: "download",
      message: "Error: boom",
      appVersion: "test-version",
      context: { target: "album", reason: "other" },
    });
  });

  it("returns immediately without waiting for the request", () => {
    fetchMock.mockReturnValue(new Promise(() => {})); // never settles
    expect(reportClientError("error", new Error("x"))).toBeUndefined();
  });

  it("drops an identical kind+message for 60 s, then sends again", () => {
    reportClientError("error", new Error("same"));
    reportClientError("error", new Error("same"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    reportClientError("playback", new Error("same")); // other kind
    reportClientError("error", new Error("other")); // other message
    expect(fetchMock).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(DEDUPE_MS - 1);
    reportClientError("error", new Error("same"));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(2);
    reportClientError("error", new Error("same"));
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("caps reports at 25 per page load", () => {
    for (let i = 0; i < MAX_REPORTS_PER_PAGE_LOAD + 10; i++) {
      reportClientError("error", new Error(`e${i}`));
    }
    expect(fetchMock).toHaveBeenCalledTimes(25);
  });

  it("drops reports while offline, and does not count them", () => {
    setOnline(false);
    reportClientError("error", new Error("offline"));
    expect(fetchMock).not.toHaveBeenCalled();
    setOnline(true);
    reportClientError("error", new Error("offline")); // not deduped by the dropped one
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never throws: not for a throwing fetch, a rejecting fetch, or odd input", async () => {
    fetchMock.mockImplementation(() => {
      throw new Error("sync fail");
    });
    expect(() => reportClientError("error", new Error("a"))).not.toThrow();
    fetchMock.mockRejectedValue(new Error("network"));
    expect(() => reportClientError("error", new Error("b"))).not.toThrow();
    vi.stubGlobal("fetch", undefined);
    expect(() => reportClientError("error", Object.create(null))).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("does not leave an unhandled rejection behind when the request fails", async () => {
    const seen = vi.fn();
    window.addEventListener("unhandledrejection", seen);
    fetchMock.mockRejectedValue(new Error("network"));
    reportClientError("error", new Error("c"));
    await vi.advanceTimersByTimeAsync(10);
    window.removeEventListener("unhandledrejection", seen);
    expect(seen).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1); // and it did not report its own failure
  });
});

describe("shouldIgnoreWindowError", () => {
  it("ignores ResizeObserver loop messages", () => {
    expect(
      shouldIgnoreWindowError({
        message: "ResizeObserver loop completed with undelivered notifications.",
      }),
    ).toBe(true);
    expect(shouldIgnoreWindowError({ message: "ResizeObserver loop limit exceeded" })).toBe(true);
  });
  it("ignores other origins and extensions, keeps same-origin errors", () => {
    expect(shouldIgnoreWindowError({ filename: "chrome-extension://abc/content.js" })).toBe(true);
    expect(shouldIgnoreWindowError({ filename: "https://cdn.example/x.js" })).toBe(true);
    expect(shouldIgnoreWindowError({ stack: "Error\n at moz-extension://abc/x.js:1:1" })).toBe(
      true,
    );
    expect(shouldIgnoreWindowError({ filename: `${location.origin}/_app/immutable/a.js` })).toBe(
      false,
    );
    expect(shouldIgnoreWindowError({ filename: "", message: "boom" })).toBe(false);
  });
});
