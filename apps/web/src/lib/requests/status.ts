/** Plain-language copy and helpers for album requests (PHASE7-SPEC 7b). */
import type { MusicRequestStatus, MusicRequestView, RequestSearchResult } from "@soundbucket/api";
import { ApiError } from "../api/client";

/** Requests still moving toward the library (the member's page keeps polling while one exists). */
export const IN_FLIGHT: readonly MusicRequestStatus[] = [
  "pending_approval",
  "sent",
  "downloading",
  "imported",
];

/** A request in one of these may be asked for again. */
export const REQUESTABLE_AGAIN: readonly MusicRequestStatus[] = ["rejected", "cancelled", "failed"];

/** Statuses in which the requester may delete their own request (approvers may delete any). */
const REQUESTER_DELETABLE: readonly MusicRequestStatus[] = [
  "pending_approval",
  "available",
  "rejected",
  "cancelled",
  "failed",
];

/** Same rule as `DELETE /api/requests/:id`: approvers any request, the requester a settled one. */
export function canDelete(
  r: Pick<MusicRequestView, "status" | "mine">,
  opts: { approver: boolean },
): boolean {
  if (opts.approver) return true;
  return r.mine && REQUESTER_DELETABLE.includes(r.status);
}

/** Lidarr may already know about a request in one of these, so deleting it should say so. */
export function sentToLidarr(status: MusicRequestStatus): boolean {
  return (
    status === "sent" || status === "downloading" || status === "imported" || status === "stalled"
  );
}

export function percent(progress: number | null | undefined): number | null {
  if (progress === null || progress === undefined || !Number.isFinite(progress)) return null;
  return Math.min(100, Math.max(0, Math.round(progress * 100)));
}

/** Short chip text. */
export function chipLabel(status: MusicRequestStatus): string {
  switch (status) {
    case "pending_approval":
      return "Waiting";
    case "rejected":
      return "Not approved";
    case "sent":
      return "Looking";
    case "downloading":
      return "Downloading";
    case "imported":
      return "Almost ready";
    case "available":
      return "Ready";
    case "stalled":
      return "Not found yet";
    case "failed":
      return "Problem";
    case "cancelled":
      return "Cancelled";
  }
}

/** The one-line status shown under a request. */
export function statusLine(r: Pick<MusicRequestView, "status" | "progress" | "reason">): string {
  switch (r.status) {
    case "pending_approval":
      return "Waiting for approval";
    case "rejected":
      return r.reason ? `Not approved: ${r.reason}` : "Not approved";
    case "sent":
      return "Looking for it";
    case "downloading": {
      const p = percent(r.progress);
      return p === null ? "Downloading" : `Downloading · ${p}%`;
    }
    case "imported":
      return "Almost ready";
    case "available":
      return "Ready";
    case "stalled":
      return "Not found yet. Still watching for it";
    case "failed":
      return "Couldn't request this. An admin has been told";
    case "cancelled":
      return "Cancelled";
  }
}

/** The label under the title: EP, Single, Live or Compilation (a plain album gets none). */
export function typeLabel(r: { type: string | null; secondaryTypes?: string[] }): string | null {
  const sec = r.secondaryTypes ?? [];
  for (const want of ["Live", "Compilation"]) {
    if (sec.some((s) => s.toLowerCase() === want.toLowerCase())) return want;
  }
  const t = r.type?.toLowerCase();
  if (t === "ep") return "EP";
  if (t === "single") return "Single";
  return null;
}

/** "Artist · 2019 · EP" */
export function metaLine(r: {
  artist: string;
  year: number | null;
  type: string | null;
  secondaryTypes?: string[];
}): string {
  return [r.artist, r.year ? String(r.year) : null, typeLabel(r)].filter(Boolean).join(" · ");
}

/** Search results: the state a card is in. */
export type CardState =
  | { kind: "library"; itemId: string }
  | { kind: "requested"; id: string; status: MusicRequestStatus }
  | { kind: "request" };

export function cardState(r: RequestSearchResult): CardState {
  if (r.inLibrary) return { kind: "library", itemId: r.inLibrary };
  if (r.request && !REQUESTABLE_AGAIN.includes(r.request.status)) {
    return { kind: "requested", id: r.request.id, status: r.request.status };
  }
  return { kind: "request" };
}

/** "5 min ago", "3 h ago", "2 days ago". */
export function ageText(at: number, now = Date.now()): string {
  const min = Math.floor(Math.max(0, now - at) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return `${d} ${d === 1 ? "day" : "days"} ago`;
}

/** Plain words for a failed requests call. */
export function requestError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.isNetwork) return "Can't reach the server.";
    switch (err.code) {
      case "request_quota":
        return "You've used all of today's requests. You can request again tomorrow.";
      case "too_many_open_requests":
        return "You have a lot of requests open already. Try again when some are ready.";
      case "lidarr_unavailable":
      case "lidarr_disabled":
        return "Requests are unavailable right now. Try again later.";
      case "requests_not_allowed":
        return "Album requests aren't turned on for your account.";
      case "rate_limited":
        return "Too many searches. Wait a moment and try again.";
    }
    if (err.status === 503) return "Requests are unavailable right now. Try again later.";
  }
  return "Something went wrong. Try again.";
}
