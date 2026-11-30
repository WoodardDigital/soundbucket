import type { MusicRequestStatus } from "@soundbucket/api";
import { describe, expect, it } from "vitest";
import { ApiError } from "../api/client";
import { req, result } from "../testing/request-fixtures";
import {
  ageText,
  canDelete,
  cardState,
  chipLabel,
  metaLine,
  percent,
  requestError,
  sentToLidarr,
  statusLine,
  typeLabel,
} from "./status";

describe("statusLine", () => {
  const lines: [MusicRequestStatus, string][] = [
    ["pending_approval", "Waiting for approval"],
    ["sent", "Looking for it"],
    ["imported", "Almost ready"],
    ["available", "Ready"],
    ["stalled", "Not found yet. Still watching for it"],
    ["failed", "Couldn't request this. An admin has been told"],
    ["cancelled", "Cancelled"],
  ];
  for (const [status, text] of lines) {
    it(`${status} reads "${text}"`, () => {
      expect(statusLine(req({ status }))).toBe(text);
    });
  }

  it("shows the reason on a rejection, and the percentage while downloading", () => {
    expect(statusLine(req({ status: "rejected", reason: "Already have it" }))).toBe(
      "Not approved: Already have it",
    );
    expect(statusLine(req({ status: "rejected" }))).toBe("Not approved");
    expect(statusLine(req({ status: "downloading", progress: 0.42 }))).toBe("Downloading · 42%");
    expect(statusLine(req({ status: "downloading", progress: null }))).toBe("Downloading");
  });

  it("clamps the percentage", () => {
    expect(percent(1.7)).toBe(100);
    expect(percent(-1)).toBe(0);
    expect(percent(undefined)).toBeNull();
  });

  it("has a short chip for every status", () => {
    expect(chipLabel("pending_approval")).toBe("Waiting");
    expect(chipLabel("available")).toBe("Ready");
  });
});

describe("labels", () => {
  it("labels EP, Single, Live and Compilation, but not a plain album", () => {
    expect(typeLabel({ type: "EP" })).toBe("EP");
    expect(typeLabel({ type: "Single" })).toBe("Single");
    expect(typeLabel({ type: "Album", secondaryTypes: ["Live"] })).toBe("Live");
    expect(typeLabel({ type: "Album", secondaryTypes: ["Compilation"] })).toBe("Compilation");
    expect(typeLabel({ type: "Album", secondaryTypes: [] })).toBeNull();
  });

  it("builds the artist · year · type line", () => {
    expect(metaLine({ artist: "Miles", year: 1959, type: "EP" })).toBe("Miles · 1959 · EP");
    expect(metaLine({ artist: "Miles", year: null, type: "Album" })).toBe("Miles");
  });
});

describe("cardState", () => {
  it("prefers the library, then an open request, then Request", () => {
    expect(cardState(result({ inLibrary: "al1" }))).toEqual({ kind: "library", itemId: "al1" });
    expect(cardState(result({ request: { id: "r1", status: "sent" } }))).toEqual({
      kind: "requested",
      id: "r1",
      status: "sent",
    });
    expect(cardState(result())).toEqual({ kind: "request" });
  });

  it("lets a rejected, cancelled or failed request be asked for again", () => {
    for (const status of ["rejected", "cancelled", "failed"] as const) {
      expect(cardState(result({ request: { id: "r1", status } }))).toEqual({ kind: "request" });
    }
  });
});

describe("ageText", () => {
  it("speaks in minutes, hours and days", () => {
    const now = 10 * 86_400_000;
    expect(ageText(now - 10_000, now)).toBe("just now");
    expect(ageText(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(ageText(now - 3 * 3_600_000, now)).toBe("3 h ago");
    expect(ageText(now - 86_400_000, now)).toBe("1 day ago");
    expect(ageText(now - 3 * 86_400_000, now)).toBe("3 days ago");
  });
});

describe("requestError", () => {
  const http = (status: number, code: string) =>
    new ApiError({ kind: "http", status, code, message: code });
  it("explains quota, unavailable and not-allowed in plain words", () => {
    expect(requestError(http(429, "request_quota"))).toContain("request again tomorrow");
    expect(requestError(http(503, "lidarr_unavailable"))).toBe(
      "Requests are unavailable right now. Try again later.",
    );
    expect(requestError(http(403, "requests_not_allowed"))).toContain("aren't turned on");
    expect(requestError(new ApiError({ kind: "network" }))).toBe("Can't reach the server.");
    expect(requestError(new Error("x"))).toBe("Something went wrong. Try again.");
  });
});

describe("canDelete", () => {
  const all: MusicRequestStatus[] = [
    "pending_approval",
    "sent",
    "downloading",
    "imported",
    "available",
    "stalled",
    "failed",
    "rejected",
    "cancelled",
  ];
  const ok: MusicRequestStatus[] = [
    "pending_approval",
    "available",
    "rejected",
    "cancelled",
    "failed",
  ];
  for (const status of all) {
    it(`${status}: requester ${ok.includes(status) ? "can" : "cannot"}, approver can`, () => {
      expect(canDelete({ status, mine: true }, { approver: false })).toBe(ok.includes(status));
      expect(canDelete({ status, mine: true }, { approver: true })).toBe(true);
    });
  }
  it("a follower who is not the requester cannot, unless an approver", () => {
    expect(canDelete({ status: "available", mine: false }, { approver: false })).toBe(false);
    expect(canDelete({ status: "sent", mine: false }, { approver: true })).toBe(true);
  });
  it("sentToLidarr flags the statuses Lidarr may know about", () => {
    expect(all.filter(sentToLidarr)).toEqual(["sent", "downloading", "imported", "stalled"]);
  });
});
