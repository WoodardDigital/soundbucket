import type { MusicRequestView, RequestSearchResult, RequestsConfig } from "@soundbucket/api";

export function cfg(over: Partial<RequestsConfig> = {}): RequestsConfig {
  return {
    enabled: true,
    canRequest: true,
    mode: "auto",
    remainingToday: 7,
    maxOpen: 25,
    canApprove: false,
    ...over,
  };
}

export function result(over: Partial<RequestSearchResult> = {}): RequestSearchResult {
  return {
    mbid: "rg-1",
    title: "Kind of Blue",
    artist: "Miles Davis",
    year: 1959,
    type: "Album",
    secondaryTypes: [],
    cover: "/api/requests/cover?u=https%3A%2F%2Fcoverartarchive.org%2Fx.jpg",
    inLibrary: null,
    request: null,
    ...over,
  };
}

export function req(over: Partial<MusicRequestView> = {}): MusicRequestView {
  return {
    id: "r1",
    mbid: "rg-1",
    title: "Kind of Blue",
    artist: "Miles Davis",
    year: 1959,
    type: "Album",
    cover: null,
    status: "sent",
    progress: null,
    itemId: null,
    reason: null,
    error: null,
    requester: null,
    mine: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    sentAt: null,
    availableAt: null,
    ...over,
  };
}
