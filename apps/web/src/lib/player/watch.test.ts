import { describe, expect, it, vi } from "vitest";
import { RESUME_REFUSED, type VideoLike, WatchMachine, watchAvailability } from "./watch";

class FakeEl implements VideoLike {
  currentTime = 0;
  paused = true;
  src = "";
  refuse = false;
  plays = 0;
  loads = 0;
  attrs: string[] = [];
  async play() {
    if (this.refuse) throw new DOMException("no", "NotAllowedError");
    this.paused = false;
    this.plays++;
  }
  pause() {
    this.paused = true;
  }
  removeAttribute(n: string) {
    this.attrs.push(n);
    if (n === "src") this.src = "";
  }
  load() {
    this.loads++;
  }
  requestPictureInPicture = vi.fn(async () => ({}));
}

function setup() {
  const audio = new FakeEl();
  const video = new FakeEl();
  const toast = vi.fn();
  const changes: string[] = [];
  const m = new WatchMachine({ audio, video, toast, onChange: (s) => changes.push(s) });
  return { audio, video, toast, changes, m };
}

describe("Watch hand-off", () => {
  it("carries the position into the video and starts it playing when audio was playing", async () => {
    const { audio, video, m, changes } = setup();
    audio.currentTime = 123.4;
    audio.paused = false;
    expect(m.open("https://pub/v.mp4")).toBe(true);
    expect(audio.paused).toBe(true);
    expect(video.src).toBe("https://pub/v.mp4");
    expect(m.state).toBe("video");
    expect(m.active()).toBe(video);
    await m.onVideoMetadata();
    expect(Math.abs(video.currentTime - 123.4)).toBeLessThan(1);
    expect(video.paused).toBe(false);
    expect(changes).toEqual(["video"]);
  });

  it("does not start the video when the audio was paused", async () => {
    const { audio, video, m } = setup();
    audio.currentTime = 10;
    m.open("u");
    await m.onVideoMetadata();
    expect(video.currentTime).toBe(10);
    expect(video.paused).toBe(true);
  });

  it("hands the position back to the audio element within a second and resumes", async () => {
    const { audio, video, m } = setup();
    audio.currentTime = 50;
    audio.paused = false;
    m.open("u");
    await m.onVideoMetadata();
    video.currentTime = 71.9; // watched for a while
    const r = await m.close("close");
    expect(r).toEqual({ positionSec: 71.9, resumed: true });
    expect(Math.abs(audio.currentTime - 71.9)).toBeLessThan(1);
    expect(audio.paused).toBe(false);
    expect(video.paused).toBe(true);
    expect(video.attrs).toContain("src");
    expect(video.loads).toBe(1);
    expect(m.state).toBe("audio");
  });

  it("does not resume when the video was paused", async () => {
    const { audio, video, m } = setup();
    audio.currentTime = 5;
    m.open("u");
    video.currentTime = 9;
    video.paused = true;
    const r = await m.close("close");
    expect(r?.resumed).toBe(false);
    expect(audio.currentTime).toBe(9);
    expect(audio.paused).toBe(true);
  });

  it("stays paused with a toast when the browser refuses the resume", async () => {
    const { audio, video, m, toast } = setup();
    audio.paused = false;
    m.open("u");
    video.paused = false;
    video.currentTime = 30;
    audio.refuse = true;
    const r = await m.close("back");
    expect(r?.resumed).toBe(false);
    expect(toast).toHaveBeenCalledWith(RESUME_REFUSED);
    expect(audio.paused).toBe(true);
    expect(audio.currentTime).toBe(30);
  });

  it("a refused video play on metadata also toasts", async () => {
    const { audio, video, m, toast } = setup();
    audio.paused = false;
    m.open("u");
    video.refuse = true;
    await m.onVideoMetadata();
    expect(toast).toHaveBeenCalledWith(RESUME_REFUSED);
  });

  it("closing on the PiP window leaving works the same", async () => {
    const { audio, video, m } = setup();
    audio.paused = false;
    m.open("u");
    video.paused = false;
    video.currentTime = 12;
    const r = await m.close("pip-left");
    expect(r?.positionSec).toBe(12);
    expect(audio.paused).toBe(false);
  });

  it("video ended: back to audio at the end, paused", async () => {
    const { audio, video, m } = setup();
    audio.paused = false;
    m.open("u");
    video.paused = false;
    video.currentTime = 2700;
    const r = await m.close("ended");
    expect(r).toEqual({ positionSec: 2700, resumed: false });
    expect(audio.paused).toBe(true);
    expect(audio.currentTime).toBe(2700);
  });

  it("switching episodes releases the video and never resumes audio", async () => {
    const { audio, video, m } = setup();
    audio.paused = false;
    m.open("u");
    video.paused = false;
    const r = await m.close("switch");
    expect(r?.resumed).toBe(false);
    expect(audio.paused).toBe(true);
    expect(m.state).toBe("audio");
  });

  it("re-opens the audio source at the position when the element lost it", async () => {
    const audio = new FakeEl();
    const video = new FakeEl();
    const reopen = vi.fn();
    const m = new WatchMachine({
      audio,
      video,
      toast: vi.fn(),
      audioHasSource: () => false,
      reopenAudio: reopen,
    });
    m.open("u");
    video.currentTime = 44;
    await m.close("close");
    expect(reopen).toHaveBeenCalledWith(44);
  });

  it("opening twice and closing without opening are harmless", async () => {
    const { m } = setup();
    expect(await m.close()).toBeNull();
    m.open("a");
    expect(m.open("b")).toBe(false);
  });

  it("picture-in-picture is optional and never throws", async () => {
    const { video, m } = setup();
    expect(await m.enterPictureInPicture()).toBe(true);
    video.requestPictureInPicture.mockRejectedValueOnce(new Error("blocked"));
    expect(await m.enterPictureInPicture()).toBe(false);
    const noPip = new FakeEl();
    (noPip as { requestPictureInPicture?: unknown }).requestPictureInPicture = undefined;
    const bare = new WatchMachine({ audio: new FakeEl(), video: noPip, toast: vi.fn() });
    expect(await bare.enterPictureInPicture()).toBe(false);
  });
});

describe("Watch availability", () => {
  const base = {
    mediaKind: "video" as const,
    online: true,
    hasWatchSource: true,
    downloaded: false,
    downloadedAudioOnly: false,
  };
  it("is hidden for audio episodes", () => {
    expect(watchAvailability({ ...base, mediaKind: "audio" }).shown).toBe(false);
  });
  it("works online with a watch source", () => {
    expect(watchAvailability(base)).toEqual({ shown: true, enabled: true, reason: null });
  });
  it("is disabled offline unless a video copy is downloaded", () => {
    expect(watchAvailability({ ...base, online: false })).toMatchObject({
      enabled: false,
      reason: "You're offline",
    });
    expect(watchAvailability({ ...base, online: false, downloaded: true })).toMatchObject({
      enabled: true,
    });
  });
  it("an audio-only download disables Watch with the reason", () => {
    expect(
      watchAvailability({ ...base, online: false, downloaded: true, downloadedAudioOnly: true }),
    ).toEqual({ shown: true, enabled: false, reason: "Video isn't downloaded" });
  });
});
