/**
 * The Share sheet's preview: plays the selected part once, on its own audio element and on the
 * member's normal stream. The main player is paused first (and left paused); the queue, the saved
 * position and the play history are never touched, because nothing here goes near them.
 */
import { api } from "../api/client";
import { player } from "../player/engine.svelte";
import { musicPlayer } from "../player/music-engine.svelte";
import { mapPosition } from "../player/position";
import { pickEpisodeSource } from "../player/spoken";
import type { ShareTarget } from "./store.svelte";

export interface PreviewFile {
  offsetMs: number;
  durationMs: number;
  url: string;
}

/** Where a share's audio can be streamed from, and how long the whole item is when the server says. */
export interface PreviewSource {
  durationMs: number | null;
  /** One entry for a song or an episode; every file of an audiobook or sermon, in order. */
  files: PreviewFile[];
  /** An episode's same-origin proxy URL, tried once when the direct one fails. */
  fallbackUrl: string | null;
}

/** The member's normal stream for the target. Throws what the API throws. */
export async function resolveSource(target: ShareTarget): Promise<PreviewSource> {
  if (target.kind === "track") {
    const res = await api.trackStreams([target.id]);
    const t = res.tracks.find((x) => x.trackId === target.id);
    if (!t) throw new Error("unavailable");
    return {
      durationMs: t.durationMs,
      files: [{ offsetMs: 0, durationMs: t.durationMs, url: t.url }],
      fallbackUrl: null,
    };
  }
  if (target.kind === "episode") {
    const s = await api.episodeStream(target.id);
    const pick = pickEpisodeSource(false, s, false);
    if (pick?.kind !== "url") throw new Error("unavailable");
    return {
      durationMs: s.durationMs,
      files: [{ offsetMs: 0, durationMs: s.durationMs ?? 0, url: pick.url }],
      fallbackUrl: s.fallbackUrl === pick.url ? null : s.fallbackUrl,
    };
  }
  const s = await api.stream(target.id);
  const files = [...s.files].sort((a, b) => a.idx - b.idx);
  const last = files[files.length - 1];
  return {
    durationMs: last ? last.offsetMs + last.durationMs : null,
    files: files.map((f) => ({ offsetMs: f.offsetMs, durationMs: f.durationMs, url: f.url })),
    fallbackUrl: null,
  };
}

export interface PreviewDeps {
  makeAudio: () => HTMLAudioElement;
  /** Pause whatever the main player is doing. Called before the preview starts. */
  pauseMain: () => void;
}

export const realPreviewDeps: PreviewDeps = {
  makeAudio: () => new Audio(),
  pauseMain: () => {
    if (musicPlayer.playing) musicPlayer.pause();
    if (player.playing) player.pause();
  },
};

/** How close to the end (ms) counts as the end: `timeupdate` is coarse. */
const END_SLACK_MS = 40;
const TICK_MS = 100;

export class SharePreview {
  status = $state<"idle" | "loading" | "playing">("idle");
  error = $state<string | null>(null);
  /** Item-level position of the preview, for a moving marker. */
  positionMs = $state(0);

  private audio: HTMLAudioElement | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private run = 0;

  constructor(private deps: PreviewDeps = realPreviewDeps) {}

  get active(): boolean {
    return this.status !== "idle";
  }

  /** Play `startMs` to `endMs` (item-level) once. A second call replaces the first. */
  play(source: PreviewSource, startMs: number, endMs: number): void {
    this.stop();
    const run = ++this.run;
    this.error = null;
    this.status = "loading";
    this.deps.pauseMain();

    const spans = source.files.map((f, idx) => ({
      idx,
      offsetMs: f.offsetMs,
      durationMs: f.durationMs,
    }));
    const at = mapPosition(spans, startMs);
    const file = source.files[at.fileIdx];
    if (!file) {
      this.fail(run);
      return;
    }
    const relStart = Math.max(0, startMs - file.offsetMs);
    // The clip is cut from this one file: stop at its end like the server does.
    const fileEnd = file.durationMs > 0 ? file.durationMs : Number.POSITIVE_INFINITY;
    const relEnd = Math.min(endMs - file.offsetMs, fileEnd);
    if (relEnd <= relStart) {
      this.fail(run);
      return;
    }

    let triedFallback = false;
    const audio = this.deps.makeAudio();
    this.audio = audio;
    audio.preload = "auto";

    const stopped = () => this.run !== run;
    const check = () => {
      if (stopped()) return;
      const ms = audio.currentTime * 1000;
      this.positionMs = file.offsetMs + Math.round(ms);
      if (ms >= relEnd - END_SLACK_MS) this.stop();
    };
    audio.addEventListener("loadedmetadata", () => {
      if (stopped()) return;
      audio.currentTime = relStart / 1000;
      audio.play().catch(() => this.fail(run));
    });
    audio.addEventListener("playing", () => {
      if (stopped()) return;
      this.status = "playing";
      if (!this.timer) this.timer = setInterval(check, TICK_MS);
    });
    audio.addEventListener("timeupdate", check);
    audio.addEventListener("ended", () => !stopped() && this.stop());
    audio.addEventListener("error", () => {
      if (stopped()) return;
      if (!triedFallback && source.fallbackUrl) {
        triedFallback = true;
        audio.src = source.fallbackUrl;
        audio.load();
        return;
      }
      this.fail(run);
    });
    audio.src = file.url;
    this.positionMs = startMs;
  }

  /** Stop and let go of the stream. Safe to call at any time. */
  stop(): void {
    this.run++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const a = this.audio;
    this.audio = null;
    if (a) {
      a.pause();
      a.removeAttribute("src");
      a.load();
    }
    this.status = "idle";
  }

  private fail(run: number): void {
    if (this.run !== run) return;
    this.stop();
    this.error = "Couldn't play the preview. Check your connection.";
  }
}

/** The length of the stream from its metadata, or null when it cannot be read in time. */
export function readDuration(
  url: string,
  makeAudio: () => HTMLAudioElement = realPreviewDeps.makeAudio,
  timeoutMs = 12_000,
): Promise<number | null> {
  return new Promise((resolve) => {
    const a = makeAudio();
    const done = (ms: number | null) => {
      clearTimeout(timer);
      a.removeAttribute("src");
      a.load();
      resolve(ms);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    a.preload = "metadata";
    a.addEventListener("loadedmetadata", () =>
      done(Number.isFinite(a.duration) && a.duration > 0 ? Math.floor(a.duration * 1000) : null),
    );
    a.addEventListener("error", () => done(null));
    a.src = url;
  });
}
