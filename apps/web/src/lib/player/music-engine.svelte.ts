/**
 * Music mode of the one audio engine (3b.4, 3b.5). The element is shared with the book engine
 * (`engine.svelte.ts`); exactly one thing is loaded at a time. Queue logic lives in the pure
 * `music-queue.ts`, play accumulation in `play-tracker.ts`. Everything environmental is injected so
 * the unit tests drive it with a fake element. Music has no progress: nothing here ever touches
 * `progressQueue` or `/api/progress`, and every track starts at 0.
 */
import type {
  PlayPut,
  RadioRequest,
  RadioResponse,
  RadioSeed,
  TrackStreamsResponse,
  TrackSummary,
} from "@soundbucket/api";
import { api, coverUrl } from "../api/client";
import { session } from "../auth/session.svelte";
import { type ClientErrorContext, reportClientError } from "../client-errors";
import { artistsLine } from "../format";
import { musicAutoplay } from "../music/autoplay-pref";
import { musicDownloads } from "../offline/music-downloads.svelte";
import { syncRuntime } from "../sync-runtime.svelte";
import { toast } from "../ui/toast.svelte";
import { MAX_STREAM_RETRIES, streamNeedsRefresh, streamRetryDelay } from "./controls";
import { player } from "./engine.svelte";
import {
  clearMediaSession,
  installMediaHandlers,
  setMetadata,
  setPlaybackState,
  setPositionState,
} from "./media-session";
import { playerMode } from "./mode.svelte";
import {
  type ContextType,
  type MusicContext,
  MusicQueue,
  type Random,
  type Repeat,
} from "./music-queue";
import { PlayTracker } from "./play-tracker";
import { RadioSession } from "./radio-session";
import { reportPlaybackFailure } from "./report";

export type { MusicContext, Repeat };
export type MusicTrackContext = MusicContext<TrackSummary>;

const STALL_MS = 10_000;
export const SKIPS_BEFORE_STOP = 3;

/** Device preference: repeat and shuffle as the listener last set them. */
export const MUSIC_PREFS_KEY = "sb.music.prefs";
/** Per user: the music session to restore after a cold start. */
export const musicSessionKey = (userId: string): string => `sb.music.session.${userId}`;
const SESSION_VERSION = 1;
const SESSION_SAVE_EVERY_MS = 15_000;
const SESSION_MAX_CHARS = 1_500_000;
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Small key/value store (localStorage in the app). Every call must fail soft. */
export interface MusicStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface MusicEngineDeps {
  element(): HTMLAudioElement;
  /** Mixed listening rule 1: save the loaded book and let go of the element. */
  suspendBook(): Promise<void>;
  streams(ids: string[]): Promise<TrackStreamsResponse>;
  offlineFile(trackId: string): Promise<File | null>;
  isDownloaded(trackId: string): boolean;
  isOffline(): boolean;
  recordPlay(entry: PlayPut): void;
  now(): number;
  newId(): string;
  sleep(ms: number): Promise<void>;
  random: Random;
  notify(text: string): void;
  coverFull(track: TrackSummary): string | null;
  store: MusicStore;
  userId(): string | null;
  /** Tells the server why music stopped (fire and forget). */
  report(message: string, context: ClientErrorContext): void;
  /** `POST /api/music/radio`. Without it radio and autoplay are unavailable. */
  radio?(body: RadioRequest): Promise<RadioResponse>;
  /** The member's "Autoplay similar music" setting. Without it autoplay is off. */
  autoplayEnabled?(): boolean;
}

/** Context types whose end may start autoplay (never radio, never a virtual list). */
const AUTOPLAY_FROM: readonly ContextType[] = ["album", "playlist", "liked"];
/** Autoplay seeds from this many of the last tracks played. */
const AUTOPLAY_SEED_TRACKS = 5;

interface UrlEntry {
  url: string;
  expiresAt: number;
}

interface MusicPrefs {
  repeat: Repeat;
  shuffle: boolean;
}

/** The persisted music session (see `saveSession`). */
interface StoredSession {
  v: 1;
  context: MusicTrackContext;
  trackId: string;
  positionMs: number;
  playing: boolean;
  savedAt: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function readPrefs(store: MusicStore): MusicPrefs {
  const fallback: MusicPrefs = { repeat: "off", shuffle: false };
  const raw = store.get(MUSIC_PREFS_KEY);
  if (raw === null) return fallback;
  try {
    const v: unknown = JSON.parse(raw);
    if (!isRecord(v)) return fallback;
    const repeat = v.repeat === "all" || v.repeat === "one" ? v.repeat : "off";
    return { repeat, shuffle: v.shuffle === true };
  } catch {
    return fallback;
  }
}

function parseSession(raw: string): StoredSession | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(v) || v.v !== SESSION_VERSION) return null;
  const c = v.context;
  if (!isRecord(c) || typeof c.type !== "string" || typeof c.id !== "string") return null;
  if (typeof c.name !== "string" || !Array.isArray(c.tracks) || c.tracks.length === 0) return null;
  const tracksOk = c.tracks.every(
    (t: unknown) =>
      isRecord(t) &&
      typeof t.id === "string" &&
      typeof t.title === "string" &&
      typeof t.durationMs === "number" &&
      Array.isArray(t.artists),
  );
  if (!tracksOk) return null;
  if (typeof v.trackId !== "string") return null;
  if (typeof v.positionMs !== "number" || !Number.isFinite(v.positionMs) || v.positionMs < 0)
    return null;
  if (typeof v.playing !== "boolean") return null;
  if (typeof v.savedAt !== "number" || !Number.isFinite(v.savedAt)) return null;
  return {
    v: SESSION_VERSION,
    context: c as unknown as MusicTrackContext,
    trackId: v.trackId,
    positionMs: v.positionMs,
    playing: v.playing,
    savedAt: v.savedAt,
  };
}

export class MusicPlayer {
  // Raw state: these are replaced whole, never mutated, and a context can hold 1,000 tracks.
  context = $state.raw<MusicTrackContext | null>(null);
  current = $state.raw<TrackSummary | null>(null);
  playing = $state(false);
  loading = $state(false);
  /** Playback was asked for but the audio has run dry (the network, or the server still preparing it). */
  buffering = $state(false);
  /** True whenever the listener is waiting for audio: loading a track, or buffering mid-play. */
  get busy(): boolean {
    return this.loading || this.buffering;
  }
  error = $state<string | null>(null);
  /** Track position in ms (in memory only). */
  positionMs = $state(0);
  durationMs = $state(0);
  shuffle = $state(false);
  repeat = $state<Repeat>("off");
  offlineSource = $state(false);
  /** The context ended with repeat off: Play restarts it. */
  stopped = $state(false);
  /** The next three tracks in play order (the Up next card). */
  upNext = $state.raw<{ track: TrackSummary; pos: number }[]>([]);
  /** Everything left in this round ("Show all"). */
  remaining = $state.raw<{ track: TrackSummary; pos: number }[]>([]);
  /** Name of the context autoplay continued from ("Autoplay: similar to ..."), or null. */
  autoplayFrom = $state<string | null>(null);

  private queue: MusicQueue<TrackSummary>;
  private radio: RadioSession;
  /** Ids of tracks started in the current context, oldest first (autoplay seeds from the last 5). */
  private startedIds: string[] = [];
  private nextAutoplayFrom: string | null = null;
  private tracker: PlayTracker;
  private urls = new Map<string, UrlEntry>();
  private objectUrl: string | null = null;
  private token = 0;
  private retries = 0;
  private skips = 0;
  private wantPlay = false;
  private pendingSeekSec: number | null = null;
  private stallTimer: ReturnType<typeof setTimeout> | null = null;
  private wired = new WeakSet<HTMLAudioElement>();
  /** The stored repeat/shuffle preference; release() falls back to it. */
  private pref: MusicPrefs;
  private sessionSavedAt = 0;
  /** The user the session was last written for: sign-out may clear the session user first. */
  private sessionUid: string | null = null;

  constructor(private readonly deps: MusicEngineDeps) {
    this.queue = new MusicQueue<TrackSummary>(deps.random);
    this.radio = new RadioSession({
      radio: (body) => (deps.radio ? deps.radio(body) : Promise.reject(new Error("no radio"))),
    });
    this.tracker = new PlayTracker(deps.now, deps.newId, () => "");
    this.pref = readPrefs(deps.store);
    this.repeat = this.pref.repeat;
    this.shuffle = this.pref.shuffle;
  }

  /** Report from a non-critical path: never throws into the player. */
  private note(message: string, context: ClientErrorContext): void {
    try {
      this.deps.report(message, context);
    } catch {
      // reports are fire and forget
    }
  }

  /** The playback state a report needs, in one place. */
  private playbackContext(extra: ClientErrorContext = {}): ClientErrorContext {
    return {
      repeat: this.repeat,
      shuffle: this.shuffle,
      source: this.offlineSource ? "download" : "stream",
      positionMs: Math.round(this.positionMs),
      durationMs: this.durationMs,
      contextSize: this.queue.size,
      ...extra,
    };
  }

  private savePrefs(): void {
    try {
      this.deps.store.set(MUSIC_PREFS_KEY, JSON.stringify(this.pref));
    } catch {
      // the preference is a nicety
    }
  }

  /** Write the session so a cold start can bring the same track back, paused or not. */
  private saveSession(): void {
    const uid = this.deps.userId();
    const ctx = this.context;
    const t = this.current;
    if (!uid || !ctx || !t) return;
    const now = this.deps.now();
    const stored: StoredSession = {
      v: SESSION_VERSION,
      context: ctx,
      trackId: t.id,
      positionMs: Math.round(this.positionMs),
      playing: this.wantPlay && this.playing,
      savedAt: now,
    };
    const json = JSON.stringify(stored);
    if (json.length > SESSION_MAX_CHARS) {
      // Too big to keep: drop the older one so a cold start cannot bring back the wrong track.
      this.deps.store.remove(musicSessionKey(uid));
      return;
    }
    this.deps.store.set(musicSessionKey(uid), json);
    this.sessionSavedAt = now;
    this.sessionUid = uid;
  }

  private forgetSession(): void {
    const uid = this.deps.userId() ?? this.sessionUid;
    if (uid) this.deps.store.remove(musicSessionKey(uid));
    this.sessionUid = null;
  }

  // ---- derived ----------------------------------------------------------------------------

  get active(): boolean {
    return playerMode.current === "music" && this.current !== null;
  }
  get percent(): number {
    return this.durationMs > 0 ? Math.min(100, (this.positionMs / this.durationMs) * 100) : 0;
  }
  get coverFull(): string | null {
    return this.current ? this.deps.coverFull(this.current) : null;
  }
  isCurrentContext(type: string, id: string): boolean {
    return this.context?.type === type && this.context.id === id;
  }
  /** Offline, only downloaded tracks can play; they are skipped otherwise. */
  canPlay(t: TrackSummary): boolean {
    return !this.deps.isOffline() || this.deps.isDownloaded(t.id);
  }

  // ---- element ----------------------------------------------------------------------------

  private el(): HTMLAudioElement {
    const a = this.deps.element();
    if (this.wired.has(a)) return a;
    this.wired.add(a);
    const music = (fn: () => void) => () => {
      if (playerMode.current === "music") fn();
    };
    a.addEventListener(
      "play",
      music(() => this.onPlay()),
    );
    a.addEventListener(
      "playing",
      music(() => {
        this.skips = 0;
        this.loading = false;
        this.buffering = false;
        this.clearStall();
      }),
    );
    a.addEventListener(
      "pause",
      music(() => this.onPause()),
    );
    a.addEventListener(
      "timeupdate",
      music(() => this.onTime()),
    );
    a.addEventListener(
      "ended",
      music(() => void this.onEnded()),
    );
    a.addEventListener(
      "error",
      music(() => void this.recover(this.token)),
    );
    a.addEventListener(
      "stalled",
      music(() => this.armStall()),
    );
    a.addEventListener(
      "waiting",
      music(() => {
        if (this.wantPlay) this.buffering = true;
        this.armStall();
      }),
    );
    a.addEventListener(
      "loadedmetadata",
      music(() => {
        if (this.pendingSeekSec !== null) {
          a.currentTime = this.pendingSeekSec;
          this.pendingSeekSec = null;
        }
      }),
    );
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", (event) => {
        if (playerMode.current !== "music") return;
        const wasPlaying = this.playing;
        this.finishPlay();
        this.saveSession();
        if (wasPlaying) {
          this.note(
            "Music page closed while playing",
            this.playbackContext({
              persisted: event.persisted,
              visibility: document.visibilityState,
            }),
          );
        }
      });
    }
    return a;
  }

  private installHandlers(): void {
    // No seekbackward/seekforward: Android then shows previous/next.
    installMediaHandlers({
      play: () => void this.play(),
      pause: () => this.pause(),
      seekTo: (sec) => this.seekTo(sec * 1000),
      previous: () => void this.previous(),
      next: () => void this.next(),
    });
  }

  // ---- starting ---------------------------------------------------------------------------

  /**
   * Play a context (album or playlist) from `startTrackId`, else from the first track, or a random
   * one when shuffle is on. Takes the element from a loaded book first (rule 1).
   */
  async playContext(
    ctx: MusicTrackContext,
    startTrackId: string | null = null,
    opts: { shuffle?: boolean; autoplay?: boolean; startMs?: number } = {},
  ): Promise<void> {
    const token = ++this.token;
    this.finishPlay();
    if (playerMode.current !== "music") await this.deps.suspendBook();
    if (token !== this.token) return;
    const a = this.el();
    playerMode.current = "music";
    playerMode.releaseMusic = () => this.release();
    this.installHandlers();
    a.pause();
    a.playbackRate = 1;
    a.volume = 1;
    this.releaseObjectUrl();
    if (opts.shuffle !== undefined) this.shuffle = opts.shuffle;
    // Any context but a radio ends the radio state; only autoplay carries its label across.
    if (ctx.type !== "radio") this.radio.clear();
    this.autoplayFrom = ctx.type === "radio" ? this.nextAutoplayFrom : null;
    this.nextAutoplayFrom = null;
    this.startedIds = [];
    this.context = ctx;
    const idx = startTrackId ? ctx.tracks.findIndex((t) => t.id === startTrackId) : -1;
    this.queue.load(ctx.tracks, idx >= 0 ? idx : null, {
      shuffle: this.shuffle,
      available: (t) => this.canPlay(t),
    });
    this.queue.repeat = this.repeat;
    this.error = null;
    this.skips = 0;
    this.wantPlay = opts.autoplay ?? true;
    await this.startCurrent(token, opts.startMs ?? 0); // it syncs the view first
  }

  private syncView(): void {
    this.current = this.queue.current;
    this.shuffle = this.queue.shuffle;
    this.repeat = this.queue.repeat;
    this.stopped = this.queue.stopped;
    // one pass over the queue: Up next is the head of what remains
    const remaining = this.queue.remaining();
    this.remaining = remaining;
    this.upNext = remaining.slice(0, 3);
  }

  /** Load the queue's current track into the element and play it if wanted. */
  private async startCurrent(token: number, startMs = 0): Promise<void> {
    const t = this.queue.current;
    this.syncView();
    if (!t) {
      this.loading = false;
      return;
    }
    this.error = null;
    this.loading = true;
    this.buffering = false;
    this.positionMs = startMs;
    this.durationMs = t.durationMs;
    this.retries = 0;
    this.tracker.begin(t, this.playContextInfo());
    if (this.startedIds[this.startedIds.length - 1] !== t.id) this.startedIds.push(t.id);
    this.updateSession();
    this.saveSession();
    void this.refillRadio(token);
    const ok = await this.open(t, token, startMs / 1000);
    if (token !== this.token) return;
    if (!ok) return void (await this.recover(token));
    void this.prefetch();
    if (this.wantPlay) await this.tryPlay(token);
  }

  private playContextInfo(): {
    contextType: ContextType | null;
    contextId: string | null;
  } {
    const c = this.context;
    if (!c || c.virtual) return { contextType: null, contextId: null };
    return { contextType: c.type, contextId: c.id };
  }

  /** Point the element at the track. Returns false when no source could be had. */
  private async open(t: TrackSummary, token: number, startSec: number): Promise<boolean> {
    const src = await this.sourceFor(t);
    if (token !== this.token || !src) return token !== this.token;
    const a = this.el();
    this.pendingSeekSec = startSec > 0 ? startSec : null;
    a.src = src;
    a.playbackRate = 1;
    a.load();
    // A previous track's blob URL is no longer current once the element points elsewhere.
    if (this.objectUrl && this.objectUrl !== src) this.releaseObjectUrl();
    return true;
  }

  /** OPFS copy when downloaded, else a presigned URL; null when neither works. */
  private async sourceFor(t: TrackSummary): Promise<string | null> {
    if (this.deps.isDownloaded(t.id)) {
      const f = await this.deps.offlineFile(t.id).catch(() => null);
      if (f) {
        this.releaseObjectUrl();
        this.objectUrl = URL.createObjectURL(f);
        this.offlineSource = true;
        return this.objectUrl;
      }
    }
    this.offlineSource = false;
    if (this.deps.isOffline()) return null;
    const have = this.urls.get(t.id);
    if (!have || streamNeedsRefresh(have.expiresAt, this.deps.now())) {
      await this.fetchUrls([t.id, ...this.upcomingIds(2)]).catch(() => undefined);
    }
    return this.urls.get(t.id)?.url ?? null;
  }

  private upcomingIds(n: number): string[] {
    return this.queue
      .upNext(n)
      .map((u) => u.track.id)
      .filter((id) => !this.deps.isDownloaded(id));
  }

  private async fetchUrls(ids: string[]): Promise<void> {
    const unique = [...new Set(ids)].slice(0, 10);
    if (unique.length === 0) return;
    const res = await this.deps.streams(unique);
    for (const t of res.tracks) this.urls.set(t.trackId, { url: t.url, expiresAt: res.expiresAt });
    for (const id of res.unavailable) this.urls.delete(id);
  }

  /** Keep presigned URLs for the current and next two tracks fresh (re-requested when any is missing or near expiry). */
  async prefetch(): Promise<void> {
    if (this.deps.isOffline()) return;
    const cur = this.current;
    const ids = [
      ...(cur && !this.deps.isDownloaded(cur.id) ? [cur.id] : []),
      ...this.upcomingIds(2),
    ];
    const now = this.deps.now();
    const need = ids.filter((id) => {
      const e = this.urls.get(id);
      return !e || streamNeedsRefresh(e.expiresAt, now);
    });
    if (need.length === 0) return;
    try {
      await this.fetchUrls(ids);
    } catch {
      // the next track change retries
    }
  }

  private releaseObjectUrl(): void {
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  // ---- failures ---------------------------------------------------------------------------

  /** Retry the current track (fresh URL, same position) up to 3 times, then skip it. */
  private async recover(token: number): Promise<void> {
    const t = this.current;
    if (token !== this.token || !t || playerMode.current !== "music") return;
    if (this.retries >= MAX_STREAM_RETRIES) return this.skipCurrent(token);
    this.retries++;
    await this.deps.sleep(streamRetryDelay(this.retries));
    if (token !== this.token) return;
    this.urls.delete(t.id);
    const a = this.el();
    const at = Math.max(a.currentTime, 0);
    const ok = await this.open(t, token, at);
    if (token !== this.token) return;
    if (!ok) return this.recover(token);
    if (this.wantPlay) await this.tryPlay(token);
  }

  /** Skip a track that cannot be played; three in a row stop playback. */
  private async skipCurrent(token: number): Promise<void> {
    const t = this.current;
    if (!t) return;
    this.finishPlay();
    this.skips++;
    if (this.skips >= SKIPS_BEFORE_STOP) {
      this.loading = false;
      this.playing = false;
      this.wantPlay = false;
      this.error = "Can't play. Check your connection.";
      reportPlaybackFailure({
        userMessage: this.error,
        target: "track",
        source: this.offlineSource ? "download" : "stream",
        media: this.deps.element().error,
      });
      return;
    }
    this.note(
      "Music track skipped after playback errors",
      this.playbackContext({ mediaCode: this.deps.element().error?.code ?? null }),
    );
    this.deps.notify(`Couldn't play ${t.title}, skipped`);
    const n = this.queue.next(false);
    if (!n) return this.endOfContext();
    await this.startCurrent(token);
  }

  private async tryPlay(token: number): Promise<void> {
    const a = this.el();
    try {
      await a.play();
      this.error = null;
    } catch (err) {
      if (err instanceof DOMException && err.name === "NotAllowedError") {
        if (this.wantPlay) this.note("Music play() was blocked", this.playbackContext());
        this.wantPlay = false;
        this.loading = false;
        return;
      }
      if (!(err instanceof DOMException && err.name === "AbortError")) void this.recover(token);
    }
  }

  private armStall(): void {
    if (this.stallTimer || !this.wantPlay) return;
    const token = this.token;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (this.wantPlay && token === this.token) void this.recover(token);
    }, STALL_MS);
  }
  private clearStall(): void {
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.stallTimer = null;
  }

  // ---- transport --------------------------------------------------------------------------

  async play(): Promise<void> {
    if (!this.current) return;
    this.wantPlay = true;
    const token = this.token;
    if (this.queue.stopped) {
      this.queue.stopped = false;
      await this.startCurrent(token);
      return;
    }
    const a = this.el();
    if (!a.src) {
      this.loading = true;
      if (!(await this.open(this.current, token, this.positionMs / 1000)))
        return this.recover(token);
    } else if (this.offlineSource === false && this.deps.isOffline() === false) {
      void this.prefetch();
    }
    await this.tryPlay(token);
  }

  pause(): void {
    this.wantPlay = false;
    this.el().pause();
  }

  toggle(): void {
    if (this.playing) this.pause();
    else void this.play();
  }

  seekTo(ms: number): void {
    const t = this.current;
    if (!t) return;
    const target = Math.min(Math.max(0, ms), t.durationMs);
    this.positionMs = target;
    this.el().currentTime = target / 1000;
    this.updatePositionState();
  }

  async next(): Promise<void> {
    if (!this.current) return;
    const token = this.token;
    this.finishPlay();
    this.wantPlay = true;
    const n = this.queue.next(false);
    if (!n) return this.endOfContext();
    await this.startCurrent(token);
  }

  async previous(): Promise<void> {
    if (!this.current) return;
    const r = this.queue.previous(this.positionMs);
    if (r.restart) {
      this.finishPlay();
      const t = this.current;
      this.seekTo(0);
      this.tracker.begin(t, this.playContextInfo());
      if (this.playing) this.tracker.resume();
      return;
    }
    const token = this.token;
    this.finishPlay();
    this.wantPlay = true;
    await this.startCurrent(token);
  }

  /** A tap in Up next. */
  async jumpToOrder(pos: number): Promise<void> {
    const token = this.token;
    this.finishPlay();
    if (!this.queue.jumpToOrder(pos)) return;
    this.wantPlay = true;
    await this.startCurrent(token);
  }

  setShuffle(on: boolean): void {
    this.shuffle = on;
    this.queue.setShuffle(on);
    this.syncView();
    this.pref = { ...this.pref, shuffle: this.shuffle };
    this.savePrefs();
    void this.prefetch();
  }
  toggleShuffle(): void {
    this.setShuffle(!this.shuffle);
  }
  cycleRepeat(): void {
    this.queue.cycleRepeat();
    this.syncView();
    this.pref = { ...this.pref, repeat: this.repeat };
    this.savePrefs();
  }

  // ---- element events ---------------------------------------------------------------------

  private onPlay(): void {
    this.playing = true;
    this.tracker.resume();
    setPlaybackState("playing");
    this.saveSession();
  }

  private onPause(): void {
    this.playing = false;
    this.buffering = false;
    this.tracker.pause();
    this.clearStall();
    setPlaybackState("paused");
    this.saveSession();
  }

  private onTime(): void {
    if (!this.current) return;
    this.positionMs = this.el().currentTime * 1000;
    this.updatePositionState();
    if (this.deps.now() - this.sessionSavedAt >= SESSION_SAVE_EVERY_MS) this.saveSession();
  }

  private async onEnded(): Promise<void> {
    const token = this.token;
    this.finishPlay();
    this.wantPlay = true;
    const t = this.queue.next(true);
    if (!t) return this.endOfContext();
    if (this.queue.repeat === "one" && t.id === this.current?.id) {
      // Repeat one: replay the same track.
      this.tracker.begin(t, this.playContextInfo());
      this.seekTo(0);
      await this.tryPlay(token);
      return;
    }
    await this.startCurrent(token);
  }

  // ---- radio and autoplay -----------------------------------------------------------------

  /** Needs the server's radio. Radio is a context of its own, so it never autoplays. */
  get radioAvailable(): boolean {
    return !!this.deps.radio;
  }

  /**
   * Start a radio from a seed: play the first batch as a `radio` context (history reports
   * contextType "radio"). Throws when the request fails, returns false when it had no songs.
   */
  async startRadio(seed: RadioSeed, id = "radio"): Promise<boolean> {
    const res = await this.radio.start(seed);
    if (res.tracks.length === 0) return false;
    this.nextAutoplayFrom = null;
    await this.playContext({
      type: "radio",
      id,
      name: `${res.seedTitle} radio`,
      tracks: res.tracks,
    });
    return true;
  }

  /** Top up a radio queue that is running low. Never throws; one fetch at a time. */
  private async refillRadio(token: number): Promise<void> {
    if (this.context?.type !== "radio" || this.deps.isOffline()) return;
    if (!this.radio.needsMore(this.queue.remaining().length)) return;
    const more = await this.radio.nextBatch();
    if (more.length === 0 || token !== this.token || this.context?.type !== "radio") return;
    this.queue.extend(more);
    this.context = { ...this.context, tracks: this.queue.tracks };
    this.syncView();
  }

  private autoplayAllowed(): boolean {
    const c = this.context;
    return (
      !!c &&
      !!this.deps.radio &&
      !!this.deps.autoplayEnabled?.() &&
      !this.deps.isOffline() &&
      this.queue.repeat === "off" &&
      !c.virtual &&
      AUTOPLAY_FROM.includes(c.type)
    );
  }

  /** Continue with similar music after an album, playlist or Liked Songs ends. */
  private async startAutoplay(token: number): Promise<void> {
    const c = this.context as MusicTrackContext;
    const ids = [...new Set(this.startedIds)].slice(-AUTOPLAY_SEED_TRACKS);
    try {
      const res = await this.radio.start(
        { type: "tracks", ids },
        { exclude: c.tracks.map((t) => t.id) },
      );
      if (token !== this.token) return;
      if (res.tracks.length === 0) return this.restAtEnd();
      this.nextAutoplayFrom = c.name;
      await this.playContext({
        type: "radio",
        id: "radio",
        name: `Similar to ${c.name}`,
        tracks: res.tracks,
      });
    } catch {
      if (token === this.token) this.restAtEnd();
    }
  }

  /** The "×" on the autoplay banner: stop here and forget the radio. Autoplay never restarts itself. */
  stopAutoplay(): void {
    this.token++;
    this.radio.clear();
    this.autoplayFrom = null;
    this.finishPlay();
    this.restAtEnd();
  }

  /** Repeat off and the last track ended: autoplay if wanted, else rest at the start of the round. */
  private endOfContext(): void {
    this.note("Music stopped at the end of the context", this.playbackContext());
    if (this.autoplayAllowed()) {
      this.loading = true;
      void this.startAutoplay(this.token);
      return;
    }
    this.restAtEnd();
  }

  private restAtEnd(): void {
    this.wantPlay = false;
    this.playing = false;
    this.loading = false;
    this.el().pause();
    this.positionMs = 0;
    this.syncView();
    setPlaybackState("paused");
    this.saveSession(); // after the pause listener, so the resting position (0) is what is kept
  }

  // ---- plays ------------------------------------------------------------------------------

  /** Close the current track's play: one history entry if it passed the threshold. Idempotent. */
  private finishPlay(): void {
    const e = this.tracker.finish(!this.offlineSource);
    if (e) this.deps.recordPlay(e);
  }

  // ---- lifecycle --------------------------------------------------------------------------

  /** Mixed listening rule 2: a book is about to take the element. */
  release(): void {
    this.token++;
    this.finishPlay();
    this.clearStall();
    const a = this.deps.element();
    a.pause();
    a.playbackRate = 1;
    a.volume = 1;
    this.releaseObjectUrl();
    this.urls.clear();
    this.queue.load([], null);
    this.queue.setAvailable(null);
    this.queue.shuffle = false;
    this.queue.repeat = "off";
    this.context = null;
    this.current = null;
    this.radio.clear();
    this.autoplayFrom = null;
    this.nextAutoplayFrom = null;
    this.startedIds = [];
    this.shuffle = this.pref.shuffle;
    this.repeat = this.pref.repeat;
    this.playing = false;
    this.loading = false;
    this.buffering = false;
    this.error = null;
    this.stopped = false;
    this.wantPlay = false;
    this.positionMs = 0;
    this.durationMs = 0;
    this.upNext = [];
    this.remaining = [];
    this.pendingSeekSec = null;
    this.offlineSource = false;
    playerMode.releaseMusic = null;
    // Last: a.pause() above can fire the pause listener, which would write the session back.
    this.forgetSession();
  }

  /** Sign-out. */
  unload(): void {
    this.forgetSession();
    if (playerMode.current !== "music") return;
    this.release();
    playerMode.current = "book";
    clearMediaSession();
  }

  /**
   * Cold start: bring back the music session saved for this user, paused at its position (never
   * plays on its own). Returns false when there is nothing to restore, so the book can have it.
   * Never throws.
   */
  async restoreLast(): Promise<boolean> {
    try {
      if (this.current) return false;
      const uid = this.deps.userId();
      if (!uid) return false;
      const raw = this.deps.store.get(musicSessionKey(uid));
      if (raw === null) return false;
      const stored = parseSession(raw);
      if (!stored) return false;
      const ageMs = this.deps.now() - stored.savedAt;
      if (ageMs > SESSION_MAX_AGE_MS) return false;
      const track = stored.context.tracks.find((t) => t.id === stored.trackId);
      // Offline and not downloaded: restoring would only run the retry/skip path at boot.
      if (!track || !this.canPlay(track)) return false;
      const positionMs =
        track.durationMs > 0 ? Math.min(stored.positionMs, track.durationMs) : stored.positionMs;
      if (stored.playing) {
        this.note("Music session restored after the page closed mid-play", {
          positionMs: Math.round(positionMs),
          durationMs: track.durationMs,
          repeat: this.repeat,
          ageMs: Math.round(ageMs),
        });
      }
      await this.playContext(stored.context, stored.trackId, {
        autoplay: false,
        startMs: positionMs,
      });
      return true;
    } catch {
      return false;
    }
  }

  private updateSession(): void {
    const t = this.current;
    if (!t) return;
    setMetadata({
      title: t.title,
      artist: artistsLine(t.artists),
      album: t.albumTitle,
      artworkUrl: this.coverFull,
    });
    this.updatePositionState();
  }

  private updatePositionState(): void {
    setPositionState(this.durationMs / 1000, this.positionMs / 1000, 1);
  }
}

function realDeps(): MusicEngineDeps {
  return {
    element: () => player.element(),
    suspendBook: () => player.suspendForMusic(),
    streams: (ids) => api.trackStreams(ids),
    offlineFile: (id) => musicDownloads.trackFile(id),
    isDownloaded: (id) => musicDownloads.isTrackDownloaded(id),
    isOffline: () => session.offline,
    recordPlay: (e) => void syncRuntime.recordPlay(e),
    now: () => Date.now(),
    newId: () => crypto.randomUUID(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    random: Math.random,
    notify: (text) => void toast.show(text),
    coverFull: (t) => coverUrl(t.albumId, t.coverHash, "full"),
    store: localStore(),
    userId: () => session.userId ?? null,
    report: (message, context) => reportClientError("playback", message, context),
    radio: (body) => api.radio(body),
    autoplayEnabled: () => musicAutoplay(session.prefs),
  };
}

/** localStorage, with every call failing soft (private mode, quota, no storage at all). */
function localStore(): MusicStore {
  const ls = (): Storage | null => (typeof localStorage === "undefined" ? null : localStorage);
  return {
    get(key) {
      try {
        return ls()?.getItem(key) ?? null;
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        ls()?.setItem(key, value);
      } catch {
        // full or blocked: the preference or session is simply not kept
      }
    },
    remove(key) {
      try {
        ls()?.removeItem(key);
      } catch {
        // nothing to remove
      }
    },
  };
}

export const musicPlayer = new MusicPlayer(realDeps());
