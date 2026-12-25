import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dur = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("./preview.svelte", async (orig) => ({
  ...(await orig<typeof import("./preview.svelte")>()),
  readDuration: dur.read,
}));

import { ApiError, api } from "../api/client";
import { session } from "../auth/session.svelte";
import { musicPlayer } from "../player/music-engine.svelte";
import { toast } from "../ui/toast.svelte";
import ShareSheet from "./ShareSheet.svelte";
import { type ShareTarget, sharesStore } from "./store.svelte";

const LIMITS = {
  enabled: true,
  minMs: 5000,
  maxMusicMs: 60_000,
  maxSpokenMs: 300_000,
  ttlDays: 30,
  maxActive: 100,
  maxPlaylistTracks: 200,
};
const song: ShareTarget = {
  kind: "track",
  id: "t1",
  title: "Op. 9",
  subtitle: "Chopin",
  durationMs: 200_000,
  coverId: "al1",
  coverHash: null,
};
const podcast: ShareTarget = {
  kind: "episode",
  id: "e1",
  title: "Long talk",
  subtitle: "The Show",
  durationMs: 45 * 60_000,
  coverId: "p1",
  coverHash: null,
};
const out = (over: Record<string, unknown> = {}) => ({
  id: "s1",
  kind: "track" as const,
  targetId: "t1",
  title: "Op. 9",
  subtitle: "Chopin",
  startMs: 0,
  endMs: 30_000,
  createdAt: Date.now(),
  expiresAt: Date.now() + 30 * 86_400_000,
  state: "ready" as const,
  failure: null,
  url: "https://sb.example/s/abcdefghijklmnopqrstuv",
  path: "/s/abcdefghijklmnopqrstuv",
  trackCount: null,
  playCount: 0,
  lastPlayedAt: null,
  ...over,
});
const httpErr = (status: number, code: string, extra: Partial<ApiError> = {}) =>
  Object.assign(new ApiError({ kind: "http", status, code, retryAfterSec: null }), extra);

const startHandle = () => screen.findByRole("slider", { name: "Clip start" });
const endHandle = () => screen.findByRole("slider", { name: "Clip end" });
const now = (el: HTMLElement) => Number(el.getAttribute("aria-valuenow"));

beforeEach(() => {
  vi.restoreAllMocks();
  toast.items = [];
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  sharesStore.reset();
  sharesStore.limits = { ...LIMITS };
  musicPlayer.current = null;
  vi.spyOn(api, "trackStreams").mockResolvedValue({
    expiresAt: 1,
    tracks: [{ trackId: "t1", url: "https://cdn/t1", mime: "audio/mpeg", durationMs: 200_000 }],
    unavailable: [],
  });
  vi.spyOn(api, "episodeStream").mockResolvedValue({
    expiresAt: 1,
    source: "presigned",
    url: "https://cdn/e1",
    mime: "audio/mpeg",
    durationMs: 45 * 60_000,
    mediaKind: "audio",
    fallbackUrl: "/api/media/episodes/e1",
    watch: null,
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  sharesStore.reset();
});

async function open(t: ShareTarget = song) {
  render(ShareSheet);
  sharesStore.open(t);
  await startHandle();
}

describe("Share sheet: picking", () => {
  it("is closed until something opens it", () => {
    render(ShareSheet);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows the item and a 30 second default for a song", async () => {
    await open();
    expect(screen.getByRole("dialog", { name: "Share a clip" })).toBeInTheDocument();
    const dlg = screen.getByRole("dialog");
    expect(dlg).toHaveTextContent("Op. 9");
    expect(dlg).toHaveTextContent("Chopin");
    expect(dlg).toHaveTextContent("Song");
    expect(now(await startHandle())).toBe(0);
    expect(now(await endHandle())).toBe(30_000);
    expect(screen.getByTestId("readout")).toHaveTextContent("0:00 to 0:30 30 seconds");
    expect(screen.getByTestId("cap-note")).toHaveTextContent(
      "Clips of songs can be up to 60 seconds.",
    );
    expect(screen.queryByTestId("overview")).toBeNull();
  });

  it("spoken items default to 60 seconds and name the 5 minute cap", async () => {
    await open({ ...podcast, durationMs: 8 * 60_000 });
    expect(now(await endHandle())).toBe(60_000);
    expect(screen.getByTestId("cap-note")).toHaveTextContent("up to 5 minutes");
  });

  it("handles are sliders: arrows move 1 s, PageUp and PageDown 10 s", async () => {
    await open();
    const start = await startHandle();
    const end = await endHandle();
    await fireEvent.keyDown(start, { key: "ArrowRight" });
    expect(now(start)).toBe(1000);
    await fireEvent.keyDown(start, { key: "PageUp" });
    expect(now(start)).toBe(11_000);
    await fireEvent.keyDown(start, { key: "ArrowLeft" });
    expect(now(start)).toBe(10_000);
    await fireEvent.keyDown(end, { key: "PageDown" });
    expect(now(end)).toBe(20_000);
    await fireEvent.keyDown(end, { key: "PageUp" });
    await fireEvent.keyDown(end, { key: "ArrowUp" });
    expect(now(end)).toBe(31_000);
    expect(start).toHaveAttribute("aria-valuetext", "10 seconds");
  });

  it("a handle pushes the other one: the clip never gets under 5 s", async () => {
    await open();
    const end = await endHandle();
    for (let i = 0; i < 4; i++) await fireEvent.keyDown(end, { key: "PageDown" });
    expect(now(end)).toBe(5000);
    expect(now(await startHandle())).toBe(0);
    await fireEvent.keyDown(end, { key: "ArrowLeft" });
    expect(now(end)).toBe(5000);
  });

  it("the nudge buttons move one handle by 1 s or 5 s", async () => {
    await open();
    await fireEvent.click(screen.getByRole("button", { name: "End 5 seconds later" }));
    expect(now(await endHandle())).toBe(35_000);
    await fireEvent.click(screen.getByRole("button", { name: "Start 1 second later" }));
    expect(now(await startHandle())).toBe(1000);
    await fireEvent.click(screen.getByRole("button", { name: "Start 5 seconds earlier" }));
    // 1 s minus 5 s stops at the start of the song, where the button has nothing left to do
    expect(now(await startHandle())).toBe(0);
    expect(screen.getByRole("button", { name: "Start 5 seconds earlier" })).toBeDisabled();
    expect(
      screen.getAllByRole("button", { name: /^(Start|End) \d+ seconds? (earlier|later)$/ }),
    ).toHaveLength(8);
  });

  it("a long item shows the overview bar and a 10 minute span", async () => {
    await open(podcast);
    const bar = screen.getByTestId("overview");
    expect(bar).toHaveAttribute("role", "slider");
    const end = await endHandle();
    // the span holds 10 minutes: the end handle cannot pass it
    await fireEvent.keyDown(end, { key: "PageUp" });
    expect(screen.getByTestId("readout")).toHaveTextContent("0:00 to 1:10");
    await fireEvent.keyDown(bar, { key: "PageUp" });
    expect(now(await startHandle())).toBe(600_000);
    // the selection travelled with the span
    expect(screen.getByTestId("readout")).toHaveTextContent("10:00 to 11:10");
  });

  it("starts at the player position when this song is the loaded one", async () => {
    musicPlayer.current = { id: "t1" } as never;
    musicPlayer.positionMs = 90_000;
    await open();
    expect(now(await startHandle())).toBe(90_000);
    expect(now(await endHandle())).toBe(120_000);
    // move away, then come back with the button
    await fireEvent.keyDown(await startHandle(), { key: "PageDown" });
    await fireEvent.click(screen.getByRole("button", { name: "Start at current position" }));
    expect(now(await startHandle())).toBe(90_000);
  });

  it("has no 'Start at current position' when something else is loaded", async () => {
    musicPlayer.current = { id: "other" } as never;
    await open();
    expect(screen.queryByRole("button", { name: "Start at current position" })).toBeNull();
  });

  it("an item under 5 seconds cannot be shared", async () => {
    render(ShareSheet);
    vi.spyOn(api, "trackStreams").mockResolvedValue({
      expiresAt: 1,
      tracks: [{ trackId: "t1", url: "u", mime: "audio/mpeg", durationMs: 3000 }],
      unavailable: [],
    });
    sharesStore.open({ ...song, durationMs: 3000 });
    expect(await screen.findByText(/too short to share/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create link" })).toBeNull();
  });

  it("asks the stream for the length when the row had none", async () => {
    await open({ ...podcast, durationMs: null });
    expect(api.episodeStream).toHaveBeenCalledWith("e1");
    expect(screen.getByTestId("overview")).toBeInTheDocument();
  });

  it("says so when the stream cannot be read, and retries", async () => {
    vi.spyOn(api, "trackStreams").mockRejectedValueOnce(new ApiError({ kind: "network" }));
    render(ShareSheet);
    sharesStore.open(song);
    expect(await screen.findByText(/Couldn't load this for sharing/)).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await startHandle()).toBeInTheDocument();
  });

  it("closing the sheet closes the store", async () => {
    await open();
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(sharesStore.target).toBeNull();
  });
});

describe("Share sheet: unknown length", () => {
  const noLength = () =>
    vi.spyOn(api, "episodeStream").mockResolvedValue({
      expiresAt: 1,
      source: "presigned",
      url: "https://cdn/e1",
      mime: "audio/mpeg",
      durationMs: null,
      mediaKind: "audio",
      fallbackUrl: "/api/media/episodes/e1",
      watch: null,
    });

  it("reads the length from the audio's metadata and builds the picker", async () => {
    noLength();
    dur.read.mockResolvedValue(20 * 60_000);
    await open({ ...podcast, durationMs: null });
    expect(dur.read).toHaveBeenCalledWith("https://cdn/e1");
    expect(screen.getByTestId("overview")).toBeInTheDocument();
    expect(now(await endHandle())).toBe(60_000);
  });

  it("says 'Checking the length…' while it reads", async () => {
    noLength();
    dur.read.mockReturnValue(new Promise(() => {}));
    render(ShareSheet);
    sharesStore.open({ ...podcast, durationMs: null });
    expect(await screen.findByText("Checking the length…")).toBeInTheDocument();
  });

  it("says the length isn't known when it cannot be read, not 'too short'", async () => {
    noLength();
    dur.read.mockResolvedValue(null);
    render(ShareSheet);
    sharesStore.open({ ...podcast, durationMs: null });
    expect(
      await screen.findByText(
        "The length of this episode isn't known yet, so it can't be clipped.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/too short/)).toBeNull();
  });
});

describe("Share sheet: preview", () => {
  it("plays the selection on its own element and can be stopped", async () => {
    await open();
    const btn = screen.getByRole("button", { name: /^Preview$/ });
    await fireEvent.click(btn);
    expect(screen.getByRole("button", { name: /Loading preview/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await fireEvent.click(screen.getByRole("button", { name: /Loading preview/ }));
    expect(screen.getByRole("button", { name: /^Preview$/ })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("moving a handle ends a running preview", async () => {
    await open();
    await fireEvent.click(screen.getByRole("button", { name: /^Preview$/ }));
    await fireEvent.keyDown(await startHandle(), { key: "ArrowRight" });
    expect(screen.getByRole("button", { name: /^Preview$/ })).toBeInTheDocument();
  });
});

describe("Share sheet: creating the link", () => {
  it("sends the range, shows the link, and copies it", async () => {
    const create = vi.spyOn(api, "createShare").mockResolvedValue(out());
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await open();
    await fireEvent.keyDown(await startHandle(), { key: "PageUp" });
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    const done = await screen.findByTestId("share-done");
    expect(create).toHaveBeenCalledWith({
      kind: "track",
      id: "t1",
      startMs: 10_000,
      endMs: 30_000,
    });
    expect(within(done).getByLabelText("Link")).toHaveValue(
      "https://sb.example/s/abcdefghijklmnopqrstuv",
    );
    expect(done).toHaveTextContent(/Anyone with the link can listen/);
    expect(done).toHaveTextContent("Expires in 29 days");
    await fireEvent.click(within(done).getByRole("button", { name: "Copy" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("https://sb.example/s/abcdefghijklmnopqrstuv"),
    );
    expect(toast.items.at(-1)?.text).toBe("Link copied");
  });

  it("resolves a relative link against this page's origin", async () => {
    vi.spyOn(api, "createShare").mockResolvedValue(out({ url: "/s/abcdefghijklmnopqrstuv" }));
    await open();
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    const done = await screen.findByTestId("share-done");
    expect(within(done).getByLabelText("Link")).toHaveValue(
      `${location.origin}/s/abcdefghijklmnopqrstuv`,
    );
  });

  it("offers Share… only where the browser can", async () => {
    vi.spyOn(api, "createShare").mockResolvedValue(out());
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
    await open();
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await screen.findByTestId("share-done");
    expect(screen.queryByRole("button", { name: "Share…" })).toBeNull();
    cleanup();
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "share", { value: share, configurable: true });
    sharesStore.close();
    await open();
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await fireEvent.click(await screen.findByRole("button", { name: "Share…" }));
    expect(share).toHaveBeenCalledWith({
      title: "Op. 9",
      url: "https://sb.example/s/abcdefghijklmnopqrstuv",
    });
    Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
  });

  it("shows 'Preparing your clip…' and polls once a second until ready", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(api, "createShare").mockResolvedValue(out({ state: "preparing" }));
    const poll = vi
      .spyOn(api, "share")
      .mockResolvedValueOnce(out({ state: "preparing" }))
      .mockResolvedValue(out({ state: "ready" }));
    await open();
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(await screen.findByText("Preparing your clip…")).toBeInTheDocument();
    expect(poll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenCalledWith("s1");
    expect(screen.getByText("Preparing your clip…")).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await screen.findByTestId("share-done")).toBeInTheDocument();
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it("a failed build says why and lets the member try another part", async () => {
    vi.spyOn(api, "createShare").mockResolvedValue(
      out({ state: "failed", failure: "unsupported_audio" }),
    );
    await open();
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This audio format can't be cut into a clip.",
    );
    expect(screen.queryByTestId("share-done")).toBeNull();
    expect(screen.getByRole("button", { name: "Create link" })).toBeEnabled();
  });

  it("a build that fails while preparing is reported the same way", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(api, "createShare").mockResolvedValue(out({ state: "preparing" }));
    vi.spyOn(api, "share").mockResolvedValue(
      out({ state: "failed", failure: "source_unavailable" }),
    );
    await open();
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await screen.findByRole("alert")).toHaveTextContent(/isn't available/);
  });

  it("an invalid_range answer names the cap from the server", async () => {
    vi.spyOn(api, "createShare").mockRejectedValue(
      httpErr(400, "invalid_range", { maxMs: 45_000, minMs: 5000 }),
    );
    await open();
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Clips of songs can be up to 45 seconds.",
    );
  });

  it("shows the range the server actually used when it differs", async () => {
    vi.spyOn(api, "createShare").mockResolvedValue(out({ kind: "book", endMs: 20_000 }));
    vi.spyOn(api, "stream").mockResolvedValue({
      expiresAt: 1,
      files: [
        {
          fileId: "f1",
          idx: 0,
          url: "https://cdn/b",
          offsetMs: 0,
          durationMs: 200_000,
          mime: "audio/mpeg",
        },
      ],
    });
    await open({ ...song, kind: "book" });
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    const done = await screen.findByTestId("share-done");
    expect(within(done).getByTestId("share-used")).toHaveTextContent("0:00 to 0:20 · 20 seconds");
    expect(done).toHaveTextContent(/ends at 0:20, so your clip is 20 seconds instead of 1 minute/);
  });

  it("other errors are plain sentences", async () => {
    vi.spyOn(api, "createShare").mockRejectedValue(httpErr(409, "too_many_shares"));
    await open();
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/too many active links/);
  });

  it("is blocked offline", async () => {
    await open();
    session.onlineFlag = false;
    expect(await screen.findByText("Sharing needs a connection.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create link" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^Preview$/ })).toBeDisabled();
  });
});

describe("Share sheet: a whole playlist", () => {
  const playlist = (over: Partial<NonNullable<ShareTarget["playlist"]>> = {}): ShareTarget => ({
    kind: "playlist",
    id: "p1",
    title: "Road trip",
    subtitle: null,
    durationMs: null,
    coverId: "",
    coverHash: null,
    playlist: { trackCount: 12, longestMs: 200_000, liked: false, ...over },
  });
  const made = (over: Record<string, unknown> = {}) =>
    out({
      kind: "playlist",
      targetId: "p1",
      title: "Road trip",
      subtitle: "12 songs",
      endMs: 720_000,
      trackCount: 12,
      ...over,
    });
  async function openPlaylist(t = playlist()) {
    render(ShareSheet);
    sharesStore.open(t);
    return await screen.findByTestId("playlist-note");
  }

  it("has no slider or preview, and says what the link is", async () => {
    const note = await openPlaylist();
    expect(screen.getByRole("dialog", { name: "Share playlist" })).toBeInTheDocument();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.queryByRole("button", { name: /Preview/ })).toBeNull();
    expect(note).toHaveTextContent(
      "Anyone with the link can listen to the 12 songs in this playlist. It is a copy of the playlist as it is now; later changes are not included. It stops working after 30 days, or when you revoke it in My shares.",
    );
    expect(note).toHaveTextContent("Each song plays for up to 60 seconds.");
  });

  it("leaves the per-song sentence out when every song fits under the cap", async () => {
    const note = await openPlaylist(playlist({ longestMs: 50_000 }));
    expect(note).not.toHaveTextContent("Each song plays");
  });

  it("uses the real cap and day count", async () => {
    sharesStore.limits = { ...LIMITS, maxMusicMs: 600_000, ttlDays: 7 };
    const note = await openPlaylist(playlist({ longestMs: 700_000 }));
    expect(note).toHaveTextContent("after 7 days");
    expect(note).toHaveTextContent("Each song plays for up to 10 minutes.");
  });

  it("says the sentence when the longest song is unknown and the cap is short", async () => {
    const note = await openPlaylist(playlist({ longestMs: null }));
    expect(note).toHaveTextContent("Each song plays for up to 60 seconds.");
  });

  it("creates the link without a range, then offers Copy", async () => {
    const create = vi.spyOn(api, "createShare").mockResolvedValue(made());
    await openPlaylist();
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(create).toHaveBeenCalledWith({ kind: "playlist", id: "p1" });
    const done = await screen.findByTestId("share-done");
    expect(within(done).getByRole("button", { name: /Copy/ })).toBeInTheDocument();
    expect(screen.getByTestId("share-used")).toHaveTextContent("12 songs");
    expect(done).toHaveTextContent("listen to this playlist");
  });

  it("copies the link", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: write },
      configurable: true,
    });
    vi.spyOn(api, "createShare").mockResolvedValue(made());
    await openPlaylist();
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    await fireEvent.click(await screen.findByRole("button", { name: /Copy/ }));
    expect(write).toHaveBeenCalledWith("https://sb.example/s/abcdefghijklmnopqrstuv");
  });

  it("shows the friendly message for a playlist that is too long", async () => {
    vi.spyOn(api, "createShare").mockRejectedValue(
      httpErr(400, "playlist_too_long", { maxTracks: 200 }),
    );
    await openPlaylist();
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This playlist has more than 200 songs, which is the most that can be shared.",
    );
    expect(screen.getByRole("button", { name: "Create link" })).toBeEnabled();
  });

  it("shows the message for an empty playlist", async () => {
    vi.spyOn(api, "createShare").mockRejectedValue(httpErr(400, "empty_playlist"));
    await openPlaylist();
    await fireEvent.click(screen.getByRole("button", { name: "Create link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/no songs/);
  });

  it("cannot create offline", async () => {
    session.onlineFlag = false;
    await openPlaylist();
    expect(screen.getByRole("button", { name: "Create link" })).toBeDisabled();
  });
});
