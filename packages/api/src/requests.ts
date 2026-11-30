/**
 * Phase 7 (PHASE7-SPEC 7a.8): album requests through Lidarr. Shared by the server (request
 * validation, response tests) and the PWA.
 */
import { z } from "zod";

export const MusicRequestMode = z.enum(["off", "approval", "auto"]);
export type MusicRequestMode = z.infer<typeof MusicRequestMode>;

export const MusicRequestStatus = z.enum([
  "pending_approval",
  "rejected",
  "sent",
  "downloading",
  "imported",
  "available",
  "stalled",
  "failed",
  "cancelled",
]);
export type MusicRequestStatus = z.infer<typeof MusicRequestStatus>;

/** `GET /api/requests/config`: lets the PWA show or hide every phase 7 entry point. */
export const RequestsConfig = z.object({
  enabled: z.boolean(),
  canRequest: z.boolean(),
  /** The caller's mode (`auto` for server admins). */
  mode: MusicRequestMode,
  /** Requests left in the rolling 24 h; `null` for admins (exempt). */
  remainingToday: z.number().int().nullable(),
  maxOpen: z.number().int(),
  /** The caller can approve, reject, retry and see every request. */
  canApprove: z.boolean().optional(),
});
export type RequestsConfig = z.infer<typeof RequestsConfig>;

export const RequestSearchQuery = z.object({ q: z.string().trim().min(2).max(100) });
export type RequestSearchQuery = z.infer<typeof RequestSearchQuery>;

export const RequestSearchResult = z.object({
  mbid: z.string(),
  title: z.string(),
  artist: z.string(),
  year: z.number().int().nullable(),
  type: z.string().nullable(),
  secondaryTypes: z.array(z.string()),
  /** A same-origin `/api/requests/cover?u=` URL, or `null` (no allow-listed cover). */
  cover: z.string().nullable(),
  inLibrary: z.string().nullable(),
  request: z.object({ id: z.string(), status: MusicRequestStatus }).nullable(),
});
export type RequestSearchResult = z.infer<typeof RequestSearchResult>;
export const RequestSearchResponse = z.object({ results: z.array(RequestSearchResult) });
export type RequestSearchResponse = z.infer<typeof RequestSearchResponse>;

/** `POST /api/requests` */
export const CreateRequestBody = z.object({
  mbid: z.string().trim().min(1).max(64),
});
export type CreateRequestBody = z.infer<typeof CreateRequestBody>;

export const RejectRequestBody = z.object({
  reason: z.string().trim().max(200).optional(),
});
export type RejectRequestBody = z.infer<typeof RejectRequestBody>;

export const MusicRequestView = z.object({
  id: z.string(),
  mbid: z.string(),
  title: z.string(),
  artist: z.string(),
  year: z.number().int().nullable(),
  type: z.string().nullable(),
  cover: z.string().nullable(),
  status: MusicRequestStatus,
  /** 0 to 1 while `downloading`, when Lidarr's queue reports it. */
  progress: z.number().nullable().optional(),
  itemId: z.string().nullable(),
  /** Shown to the requester on a rejection. */
  reason: z.string().nullable(),
  /** Approvers only: the last sanitised error. */
  error: z.string().nullable().optional(),
  /** Approvers only. */
  requester: z.object({ id: z.string(), username: z.string() }).nullable().optional(),
  /** The caller asked for this request themselves (false: they only watch it). */
  mine: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
  sentAt: z.number().nullable(),
  availableAt: z.number().nullable(),
});
export type MusicRequestView = z.infer<typeof MusicRequestView>;

export const CreateRequestResponse = z.object({
  request: MusicRequestView,
  joined: z.boolean().optional(),
});
export type CreateRequestResponse = z.infer<typeof CreateRequestResponse>;

export const RequestListResponse = z.object({
  requests: z.array(MusicRequestView),
  nextCursor: z.string().nullable(),
});
export type RequestListResponse = z.infer<typeof RequestListResponse>;

export const AdminLidarrStatus = z.object({
  configured: z.boolean(),
  reachable: z.boolean(),
  version: z.string().nullable(),
  rootFolderOk: z.boolean(),
  qualityProfile: z.object({ name: z.string().nullable(), ok: z.boolean() }),
  metadataProfile: z.object({ name: z.string().nullable(), ok: z.boolean() }),
  /** `lidarr_auth`, `lidarr_unavailable`, ... when not reachable. */
  error: z.string().nullable().optional(),
  lastWebhook: z.object({ at: z.number(), event: z.string() }).nullable(),
  webhookEnabled: z.boolean().optional(),
  openRequests: z.number().int(),
  pendingApproval: z.number().int(),
});
export type AdminLidarrStatus = z.infer<typeof AdminLidarrStatus>;
