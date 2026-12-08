import { afterEach, describe, expect, it, vi } from "vitest";
import {
  backendStateText,
  defaultYoutubeOptions,
  failureText,
  youtubeApi,
  youtubeErrorMessage,
  youtubeOf,
  youtubeOptionsValid,
} from "./api";

afterEach(() => vi.unstubAllGlobals());

describe("options", () => {
  it("skip Shorts is on by default, audio only too", () => {
    expect(defaultYoutubeOptions()).toEqual({
      audioOnly: true,
      maxMinutes: null,
      skipShorts: true,
      backfill: 10,
    });
  });

  it("checks the limits", () => {
    const ok = defaultYoutubeOptions();
    expect(youtubeOptionsValid(ok)).toBe(true);
    expect(youtubeOptionsValid({ ...ok, backfill: 51 })).toBe(false);
    expect(youtubeOptionsValid({ ...ok, backfill: -1 })).toBe(false);
    expect(youtubeOptionsValid({ ...ok, maxMinutes: 0 })).toBe(false);
    expect(youtubeOptionsValid({ ...ok, maxMinutes: Number.NaN })).toBe(false);
    expect(youtubeOptionsValid({ ...ok, maxMinutes: 90 })).toBe(true);
  });

  it("youtubeOf reads the source of a show, if it has one", () => {
    expect(youtubeOf(null)).toBeNull();
    expect(youtubeOf({ id: "p" })).toBeNull();
    const y = { kind: "playlist", id: "PL1", options: defaultYoutubeOptions() };
    expect(youtubeOf({ youtube: y })).toBe(y);
  });
});

describe("messages", () => {
  it("explains the refusals of spec 9.2", () => {
    expect(youtubeErrorMessage({ code: "youtube_video_not_supported" })).toMatch(/single video/);
    expect(youtubeErrorMessage({ code: "youtube_disabled" })).toMatch(/isn't turned on/);
    expect(youtubeErrorMessage({ code: "youtube_channel_limit" })).toMatch(/limit/);
    expect(youtubeErrorMessage({ isNetwork: true })).toBe("You're offline");
    expect(youtubeErrorMessage({ code: "weird" }, "fallback")).toBe("fallback");
  });

  it("describes a blocked backend and failure codes", () => {
    expect(failureText("bot_check")).toMatch(/bot/);
    expect(failureText(null)).toBe("");
    expect(failureText("new_code")).toBe("Error: new_code");
    expect(backendStateText({ status: "ok" })).toBe("Working");
    const now = 1_000_000;
    expect(
      backendStateText(
        { status: "blocked", reason: "rate_limited", blockedUntil: now + 600_000 },
        now,
      ),
    ).toBe("Blocked. YouTube is rate limiting the server. Retrying in 10 min.");
  });
});

describe("calls", () => {
  it("uses the spec 9.10 routes", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await youtubeApi.config();
    await youtubeApi.resolve("@x");
    await youtubeApi.patchOptions("p/1", { skipShorts: false });
    await youtubeApi.adminStatus();
    await youtubeApi.adminSettings({ enabled: true, tosAck: true, backend: "invidious" });
    await youtubeApi.adminUnblock();
    const calls = fetchMock.mock.calls.map((c) => {
      const [u, i] = c as unknown as [string, RequestInit];
      return `${i.method} ${u}`;
    });
    expect(calls).toEqual([
      "GET /api/youtube/config",
      "POST /api/youtube/resolve",
      "PATCH /api/podcasts/p%2F1/youtube",
      "GET /api/admin/youtube/status",
      "PUT /api/admin/youtube/settings",
      "POST /api/admin/youtube/unblock",
    ]);
  });
});
