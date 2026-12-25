import type { ShareLimits } from "@soundbucket/api";
import { describe, expect, it } from "vitest";
import { ApiError } from "../api/client";
import { songCapNote } from "./range";
import { absoluteShareUrl, expiresText, failureText, kindLabel, shareErrorText } from "./text";

const limits: ShareLimits = {
  enabled: true,
  minMs: 5000,
  maxMusicMs: 60_000,
  maxSpokenMs: 300_000,
  ttlDays: 30,
  maxActive: 100,
  maxPlaylistTracks: 200,
};
const http = (status: number, code: string, extra: Partial<ApiError> = {}) =>
  Object.assign(new ApiError({ kind: "http", status, code, retryAfterSec: null }), extra);

describe("absoluteShareUrl", () => {
  it("leaves an absolute link alone", () => {
    expect(absoluteShareUrl("https://sb.example/s/abc", "https://other")).toBe(
      "https://sb.example/s/abc",
    );
  });
  it("resolves a relative path against where the app is open", () => {
    expect(absoluteShareUrl("/s/abc", "https://app.example")).toBe("https://app.example/s/abc");
    expect(absoluteShareUrl("/s/abc", "https://app.example/")).toBe("https://app.example/s/abc");
    expect(absoluteShareUrl("s/abc", "http://localhost:8080")).toBe("http://localhost:8080/s/abc");
  });
  it("defaults to this page's origin", () => {
    expect(absoluteShareUrl("/s/abc")).toBe(`${location.origin}/s/abc`);
  });
});

describe("shareErrorText", () => {
  it("names the cap from the error's own number", () => {
    const e = http(400, "invalid_range", { maxMs: 60_000, minMs: 5000 });
    expect(shareErrorText(e, { kind: "track", limits })).toBe(
      "Clips of songs can be up to 60 seconds. They must also be at least 5 seconds.",
    );
    expect(
      shareErrorText(http(400, "invalid_range", { maxMs: 300_000, minMs: 5000 }), {
        kind: "episode",
        limits,
      }),
    ).toContain("Clips of episodes can be up to 5 minutes.");
  });
  it("falls back to the limits when the error carries no number", () => {
    expect(shareErrorText(http(400, "invalid_range"), { kind: "track", limits })).toContain(
      "up to 60 seconds",
    );
    expect(shareErrorText(http(400, "invalid_range"), { kind: "track", limits: null })).toMatch(
      /isn't allowed/,
    );
  });
  it("covers the other codes in plain words", () => {
    const ctx = { kind: "book" as const, limits };
    expect(shareErrorText(http(400, "range_too_short"), ctx)).toMatch(/Move the start earlier/);
    expect(shareErrorText(http(403, "sharing_disabled"), ctx)).toMatch(/turned off/);
    expect(shareErrorText(http(404, "not_found"), ctx)).toMatch(/can't be shared/);
    expect(shareErrorText(http(409, "too_many_shares"), ctx)).toMatch(/too many active links/);
    expect(shareErrorText(http(503, "share_busy"), ctx)).toMatch(/busy/);
    expect(shareErrorText(http(429, "rate_limited", { retryAfterSec: 600 }), ctx)).toMatch(
      /10 minutes/,
    );
    expect(shareErrorText(http(500, "weird"), ctx)).toBe("Couldn't make the link. Try again.");
  });
  it("a lost connection says so", () => {
    const e = new ApiError({ kind: "network" });
    expect(shareErrorText(e, { kind: "track", limits })).toMatch(/needs a connection/);
    expect(shareErrorText(new Error("x"), { kind: "track", limits })).toBe(
      "Couldn't make the link. Try again.",
    );
  });
});

describe("words", () => {
  it("failure codes", () => {
    expect(failureText("source_unavailable")).toMatch(/isn't available/);
    expect(failureText("unsupported_audio")).toMatch(/format/);
    expect(failureText("too_large")).toMatch(/too large/);
    expect(failureText("build_failed")).toMatch(/couldn't be made/);
    expect(failureText(null)).toMatch(/couldn't be made/);
  });
  it("expiry", () => {
    const now = 1_000_000_000;
    expect(expiresText(now + 29.5 * 86_400_000, now)).toBe("Expires in 29 days");
    expect(expiresText(now + 1.5 * 86_400_000, now)).toBe("Expires tomorrow");
    expect(expiresText(now + 3_600_000, now)).toBe("Expires today");
    expect(expiresText(now - 1, now)).toBe("Expired");
  });
});

describe("playlist errors and labels", () => {
  it("names the playlist size limit from the error, then from the server limits", () => {
    expect(
      shareErrorText(http(400, "playlist_too_long", { maxTracks: 150 }), {
        kind: "playlist",
        limits,
      }),
    ).toBe("This playlist has more than 150 songs, which is the most that can be shared.");
    expect(shareErrorText(http(400, "playlist_too_long"), { kind: "playlist", limits })).toBe(
      "This playlist has more than 200 songs, which is the most that can be shared.",
    );
    expect(shareErrorText(http(400, "playlist_too_long"), { kind: "playlist", limits: null })).toBe(
      "This playlist has too many songs to share.",
    );
  });
  it("says an empty playlist cannot be shared and when playlist sharing is off", () => {
    expect(shareErrorText(http(400, "empty_playlist"), { kind: "playlist", limits })).toMatch(
      /no songs/,
    );
    expect(
      shareErrorText(http(403, "playlist_sharing_disabled"), { kind: "playlist", limits }),
    ).toBe("Sharing playlists is turned off on this server.");
  });
  it("labels playlists, and a kind it does not know", () => {
    expect(kindLabel("playlist")).toBe("Playlist");
    expect(kindLabel("hologram")).toBe("Link");
  });
});

describe("songCapNote", () => {
  it("is said only when a song is longer than the cap", () => {
    expect(songCapNote(60_000, 200_000)).toBe("Each song plays for up to 60 seconds.");
    expect(songCapNote(60_000, 60_000)).toBeNull();
    expect(songCapNote(600_000, 300_000)).toBeNull();
    expect(songCapNote(600_000, 700_000)).toBe("Each song plays for up to 10 minutes.");
  });
  it("when the longest song is unknown, is said whenever the cap is below 10 minutes", () => {
    expect(songCapNote(60_000, null)).toBe("Each song plays for up to 60 seconds.");
    expect(songCapNote(600_000, null)).toBeNull();
  });
});
