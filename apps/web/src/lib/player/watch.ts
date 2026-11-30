/**
 * Watch: hand a video episode between the `<audio>` element (the default, owner of the session) and a
 * full-screen `<video>` display surface (4b.6). A pure state machine over two element-like objects, so
 * it is tested with fakes. Everything optional (PiP, fullscreen, Media Session action) is try/catch.
 */

export interface MediaLike {
  currentTime: number;
  paused: boolean;
  src?: string;
  play(): Promise<void> | undefined;
  pause(): void;
  removeAttribute?(name: string): void;
  load?(): void;
}

export interface VideoLike extends MediaLike {
  requestPictureInPicture?(): Promise<unknown>;
}

export type WatchState = "audio" | "video";
export type CloseReason = "close" | "back" | "pip-left" | "ended" | "switch";

export interface WatchDeps {
  audio: MediaLike;
  video: VideoLike;
  /** Show a toast ("Tap play to continue"). */
  toast(message: string): void;
  /** Re-open the audio source at `seconds` when the audio element no longer holds one. */
  reopenAudio?(seconds: number): Promise<void> | void;
  /** True when the audio element still has its source. */
  audioHasSource?(): boolean;
  onChange?(state: WatchState): void;
}

export const RESUME_REFUSED = "Tap play to continue";

export class WatchMachine {
  state: WatchState = "audio";
  /** Position carried into the video (seconds), applied on `loadedmetadata`. */
  private carry = 0;
  private wasPlaying = false;

  constructor(private readonly deps: WatchDeps) {}

  /** The element whose clock is the engine's single position right now. */
  active(): MediaLike {
    return this.state === "video" ? this.deps.video : this.deps.audio;
  }

  /** Watch tapped (a user gesture): pause the audio, start the video at the same second. */
  open(url: string): boolean {
    if (this.state === "video") return false;
    const { audio, video } = this.deps;
    this.carry = audio.currentTime;
    this.wasPlaying = !audio.paused;
    audio.pause();
    video.src = url;
    video.currentTime = 0;
    this.state = "video";
    this.deps.onChange?.("video");
    return true;
  }

  /** `loadedmetadata` on the video: seek to the carried position, then play if it was playing. */
  async onVideoMetadata(): Promise<void> {
    if (this.state !== "video") return;
    const { video } = this.deps;
    try {
      video.currentTime = this.carry;
    } catch {
      // not seekable yet: the browser starts at 0
    }
    if (this.wasPlaying) {
      try {
        await video.play();
      } catch {
        this.deps.toast(RESUME_REFUSED);
      }
    }
  }

  /**
   * Back to audio: read the video's position and state, release the video, seek the audio element to the
   * same second and resume if the video was playing. A refused resume leaves the player paused.
   */
  async close(
    reason: CloseReason = "close",
  ): Promise<{ positionSec: number; resumed: boolean } | null> {
    if (this.state !== "video") return null;
    const { audio, video } = this.deps;
    const t = video.currentTime;
    const playing = reason === "ended" ? false : !video.paused;
    video.pause();
    video.removeAttribute?.("src");
    video.load?.();
    this.state = "audio";
    this.deps.onChange?.("audio");
    if (this.deps.audioHasSource && !this.deps.audioHasSource()) {
      await this.deps.reopenAudio?.(t);
    } else {
      audio.currentTime = t;
    }
    let resumed = false;
    if (playing && reason !== "switch") {
      try {
        await audio.play();
        resumed = true;
      } catch {
        this.deps.toast(RESUME_REFUSED);
      }
    }
    return { positionSec: t, resumed };
  }

  /** Picture-in-picture button. Absent support only hides the button; this never throws. */
  async enterPictureInPicture(): Promise<boolean> {
    const v = this.deps.video;
    if (typeof v.requestPictureInPicture !== "function") return false;
    try {
      await v.requestPictureInPicture();
      return true;
    } catch {
      return false;
    }
  }
}

/** Watch is offered for video episodes with a video source: online `watch`, or a downloaded video. */
export function watchAvailability(input: {
  mediaKind: "audio" | "video";
  online: boolean;
  hasWatchSource: boolean;
  downloaded: boolean;
  downloadedAudioOnly: boolean;
}): { shown: boolean; enabled: boolean; reason: string | null } {
  if (input.mediaKind !== "video") return { shown: false, enabled: false, reason: null };
  if (input.downloaded) {
    return input.downloadedAudioOnly
      ? { shown: true, enabled: false, reason: "Video isn't downloaded" }
      : { shown: true, enabled: true, reason: null };
  }
  if (!input.online) return { shown: true, enabled: false, reason: "You're offline" };
  return {
    shown: true,
    enabled: input.hasWatchSource,
    reason: input.hasWatchSource ? null : "No video source",
  };
}
