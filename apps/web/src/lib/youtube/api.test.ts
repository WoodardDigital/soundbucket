import { afterEach, describe, expect, it, vi } from "vitest";
import {
  backendStateText,
  defaultYoutubeOptions,
  failureText,
  notReadyMessage,
  notReadyState,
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
    const y = {
      kind: "playlist",
      id: "PL1",
      handle: null,
      options: defaultYoutubeOptions(),
      listError: null,
      lastListedAt: null,
      skippedCount: 0,
    };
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
    expect(
      backendStateText({ status: "ok", reason: null, blockedUntil: null, consecutive: 0 }),
    ).toBe("Working");
    const now = 1_000_000;
    expect(
      backendStateText(
        { status: "blocked", reason: "rate_limited", blockedUntil: now + 600_000, consecutive: 2 },
        now,
      ),
    ).toBe("Blocked. YouTube is rate limiting the server. Retrying in 10 min.");
  });
});

describe("new server codes", () => {
  it("has friendly text for each", () => {
    for (const code of [
      "youtube_list_not_supported",
      "youtube_host_not_supported",
      "youtube_input_invalid",
      "youtube_blocked",
      "youtube_backend_unavailable",
    ])
      expect(youtubeErrorMessage({ code }, "fallback")).not.toBe("fallback");
  });

  it("reads youtube_not_ready states", () => {
    const err = (state?: string) => ({ code: "youtube_not_ready", state });
    expect(notReadyState(err("downloading"))).toBe("downloading");
    expect(notReadyState(err("failed"))).toBe("failed");
    expect(notReadyState(err("not_downloaded"))).toBe("not_downloaded");
    expect(notReadyState({ code: "other" })).toBeNull();
    expect(notReadyMessage(err("downloading"))).toMatch(/^Downloading/);
    expect(notReadyMessage(err("not_downloaded"))).toMatch(/^Not downloaded yet/);
    expect(notReadyMessage(err("failed"))).toMatch(/^Download failed/);
    expect(notReadyMessage(new Error("x"))).toBeNull();
  });
});

describe("calls", () => {
  it("passes the library to resolve and sends cookies as {cookies}", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            kind: "channel",
            id: "UC1",
            displayName: "X",
            cover: null,
            handle: null,
            alreadyAdded: true,
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const r = await youtubeApi.resolve("@x", "lib1");
    expect(r.alreadyAdded).toBe(true);
    const [u, i] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(u).toBe("/api/youtube/resolve?library=lib1");
    expect(JSON.parse(i.body as string)).toEqual({ input: "@x" });
    fetchMock.mockImplementation(async () => new Response("{}", { status: 200 }));
    await youtubeApi.adminSetCookies("jar");
    const [, c] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(JSON.parse(c.body as string)).toEqual({ cookies: "jar" });
  });

  it("uses the spec 9.10 routes", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const swallow = (p: Promise<unknown>) => p.catch(() => undefined);
    await swallow(youtubeApi.config());
    await swallow(youtubeApi.resolve("@x"));
    await youtubeApi.patchOptions("p/1", { skipShorts: false });
    await swallow(youtubeApi.adminStatus());
    await swallow(youtubeApi.adminSettings({ enabled: true, tosAck: true, backend: "invidious" }));
    await youtubeApi.adminUnblock();
    await youtubeApi.adminUpdateYtdlp();
    await youtubeApi.adminRollbackYtdlp();
    await youtubeApi.adminSetCookies("x");
    await youtubeApi.adminClearCookies();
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
      "POST /api/admin/youtube/ytdlp/update",
      "POST /api/admin/youtube/ytdlp/rollback",
      "PUT /api/admin/youtube/cookies",
      "DELETE /api/admin/youtube/cookies",
    ]);
  });
});
