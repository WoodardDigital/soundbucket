/**
 * The audio engine: one HTMLAudioElement owned by the root layout (module singleton), so playback
 * survives navigation. Book position model, stream-URL refresh, progress reporting, sleep timer,
 * Media Session. UI reads the reactive fields; it never touches the element.
 */
import type {
  EpisodeDetail,
  EpisodeSegment,
  EpisodeStreamResponse,
  EpisodeSummary,
  ItemDetail,
  ItemSummary,
  ProgressRow,
  SegmentFlagPut,
  StreamResponse,
} from "@soundbucket/api";
import { ApiError, api } from "../api/client";
import { session } from "../auth/session.svelte";
import { formatClock } from "../format";
import { downloads } from "../offline/downloads.svelte";
import { episodeDownloads } from "../offline/episode-downloads.svelte";
import { getBookSpeed, setBookSpeed } from "../offline/idb";
import { episodeFile, getFile } from "../offline/opfs";
import { getQueuedProgress } from "../offline/progress-queue";
import { progressStore } from "../progress.svelte";
import { applySermonProgress, sermonAsItem } from "../sermons";
import { syncRuntime } from "../sync-runtime.svelte";
import { toast } from "../ui/toast.svelte";
import { notReadyMessage, notReadyState, youtubeNotReady } from "../youtube/api";
import {
  MAX_STREAM_RETRIES,
  nextSleepMode,
  nextSpeed,
  SKIP_BACK_MS,
  SKIP_FORWARD_MS,
  SLEEP_OFF,
  type SleepMode,
  type SleepState,
  sleepStart,
  sleepTick,
  streamNeedsRefresh,
  streamRetryDelay,
} from "./controls";
import {
  clearMediaSession,
  installMediaHandlers,
  setMetadata,
  setPlaybackState,
  setPositionState,
} from "./media-session";
import { playerMode } from "./mode.svelte";
import {
  bookPosition,
  chapterIndexAt,
  clamp,
  isFinishedAt,
  mapPosition,
  nextChapterStart,
  previousChapterStart,
  type Scope,
  scopeAt,
} from "./position";
import { reportPlaybackFailure } from "./report";
import { SKIP_TOAST_MS, SKIP_TOAST_NOUN, SkipTracker, segmentsApply } from "./skip";
import {
  bookTarget,
  canFallBackToProxy,
  episodeTarget,
  freshestResume,
  METADATA_TIMEOUT_MS,
  pickEpisodeSource,
  type SpokenTarget,
} from "./spoken";
import { type MediaLike, WatchMachine } from "./watch";

const SPEED_KEY = "sb.speed";
const PROGRESS_EVERY_MS = 10_000;
const STALL_MS = 10_000;
/** Resuming play re-reads the skip segments when they are older than this. */
const SEGMENTS_STALE_MS = 5 * 60_000;

/** The device default speed: the last speed picked for any book. A book with no saved speed uses it. */
function loadSpeed(): number {
  try {
    const v = Number(localStorage.getItem(SPEED_KEY));
    return [1, 1.2, 1.5, 2].includes(v) ? v : 1;
  } catch {
    return 1;
  }
}

export interface LoadOptions {
  autoplay?: boolean;
  /** Book position to start at. Default: server progress or a newer queued local write. */
  startMs?: number;
}

class Player {
  /** The loaded spoken target (a book or a podcast episode), or null. */
  target = $state<SpokenTarget | null>(null);
  /** Full-screen Watch overlay is showing the video of the loaded episode. */
  watching = $state(false);
  playing = $state(false);
  loading = $state(false);
  /** Playback was asked for but the audio has run dry (the network, or the server still preparing it). */
  buffering = $state(false);
  /** True whenever the listener is waiting for audio: opening an item, or buffering mid-play. */
  get busy(): boolean {
    return this.loading || this.buffering;
  }
  /** User-facing error text ("Can't play. Check your connection."), or null. */
  error = $state<string | null>(null);
  /** Book position in ms. */
  positionMs = $state(0);
  /** Speed of the loaded book: its own saved speed, else the device default. Music never changes it. */
  speed = $state(loadSpeed());
  sleep = $state<SleepState>(SLEEP_OFF);
  /** Whether the full-screen player overlay is open. */
  expanded = $state(false);
  /** The loaded copy comes from OPFS rather than the network. */
  offlineSource = $state(false);

  /** Skip segments of the loaded episode for this member (empty for books and unfetched episodes). */
  segments = $state<EpisodeSegment[]>([]);
  /** The segment the position is inside right now: drives the "Skip sponsor" button. */
  activeSegment = $state<EpisodeSegment | null>(null);

  private skipTracker = new SkipTracker();
  private segEtag: string | null = null;
  private segFetchedAt = 0;
  private skipBusy = false;
  private audio: HTMLAudioElement | null = null;
  private fileIdx = 0;
  private stream: StreamResponse | null = null;
  private epStream: EpisodeStreamResponse | null = null;
  /** Which source the element currently plays, for the one-time proxy fallback. */
  private epVia: "presigned" | "direct" | "proxy" | null = null;
  private proxyFor = new Set<string>();
  /** How long an episode may take to report `loadedmetadata` before the proxy fallback (tests shorten it). */
  metadataTimeoutMs = METADATA_TIMEOUT_MS;
  private metaTimer: ReturnType<typeof setTimeout> | null = null;
  private video: HTMLVideoElement | null = null;
  private watchMachine: WatchMachine | null = null;
  private videoUrl: string | null = null;
  private handlersFor: "book" | "episode" | null = null;
  private objectUrl: string | null = null;
  private lastWriteAt = 0;
  /**
   * The position this device last loaded or saved, and whether it has played since. A loaded but idle
   * player must not re-save that position with a fresh time (on tab hide, page close, Watch, a switch):
   * the newer time would win over progress made on another device meanwhile.
   */
  private savedPositionMs: number | null = null;
  private playedSinceSave = false;
  private listenedMs = 0;
  private playStartedAt: number | null = null;
  private progressTimer: ReturnType<typeof setInterval> | null = null;
  private sleepTimer: ReturnType<typeof setInterval> | null = null;
  private retries = 0;
  private stallTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSeekSec: number | null = null;
  private wantPlay = false;
  private lastEnded = false;
  private loadToken = 0;
  private handlersInstalled = false;

  // ---- derived ----------------------------------------------------------------------------

  /** The loaded book (detail with files and chapters), or null when nothing or an episode is loaded. */
  get item(): ItemDetail | null {
    return this.target?.book ?? null;
  }
  /** The loaded episode, or null. */
  get episode(): EpisodeDetail | null {
    return this.target?.episode ?? null;
  }
  get durationMs(): number {
    return this.target?.durationMs ?? 0;
  }
  get chapters() {
    return this.target?.chapters ?? [];
  }
  get scope(): Scope {
    return scopeAt(this.chapters, this.positionMs, this.durationMs);
  }
  get chapterIndex(): number {
    return chapterIndexAt(this.chapters, this.positionMs);
  }
  get percent(): number {
    return this.durationMs > 0
      ? Math.min(100, Math.round((this.positionMs / this.durationMs) * 100))
      : 0;
  }
  get leftMs(): number {
    return Math.max(0, this.durationMs - this.positionMs);
  }
  get coverFull(): string | null {
    return this.target?.coverUrl ?? null;
  }

  // ---- element ----------------------------------------------------------------------------

  private el(): HTMLAudioElement {
    if (this.audio) return this.audio;
    const a = new Audio();
    a.preload = "auto";
    a.preservesPitch = true;
    a.playbackRate = this.speed;
    // The element is shared with the music engine: book handlers ignore its events in music mode.
    const book = (fn: () => void) => () => {
      if (playerMode.current === "book" && !this.watching) fn();
    };
    a.addEventListener(
      "play",
      book(() => this.onPlay()),
    );
    a.addEventListener(
      "playing",
      book(() => {
        this.buffering = false;
        this.clearStall();
      }),
    );
    a.addEventListener(
      "pause",
      book(() => this.onPause()),
    );
    a.addEventListener(
      "timeupdate",
      book(() => this.onTime()),
    );
    a.addEventListener(
      "seeked",
      book(() => this.onSeeked()),
    );
    a.addEventListener(
      "ended",
      book(() => void this.onEnded()),
    );
    a.addEventListener(
      "error",
      book(() => void this.onError()),
    );
    a.addEventListener(
      "stalled",
      book(() => this.armStall()),
    );
    a.addEventListener(
      "waiting",
      book(() => {
        if (this.wantPlay) this.buffering = true;
        this.armStall();
      }),
    );
    a.addEventListener("loadedmetadata", () => {
      if (playerMode.current !== "book" || this.watching) return;
      this.clearMetaTimer();
      // Loading a new src resets playbackRate to defaultPlaybackRate (1) once the load algorithm
      // runs, which is after we set it: put the book's speed back now that the file is loaded.
      a.playbackRate = this.speed;
      a.preservesPitch = true;
      if (this.pendingSeekSec !== null) {
        a.currentTime = this.pendingSeekSec;
        this.pendingSeekSec = null;
      }
      this.adoptRealDuration(a.duration);
      this.updateSession();
    });
    this.audio = a;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden" && playerMode.current === "book")
          this.writeProgress();
      });
      window.addEventListener("pagehide", () => {
        if (playerMode.current === "book") this.writeProgress();
      });
    }
    return a;
  }

  /** The one audio element, shared with the music engine. */
  element(): HTMLAudioElement {
    return this.el();
  }

  /** The element whose clock is the position right now: the video while Watch is up. */
  private activeEl(): HTMLMediaElement | null {
    return this.watching && this.video ? this.video : this.audio;
  }

  private installHandlers(): void {
    const kind = this.target?.targetType ?? "book";
    if (this.handlersInstalled && this.handlersFor === kind) return;
    this.handlersInstalled = true;
    this.handlersFor = kind;
    const common = {
      play: () => void this.play(),
      pause: () => this.pause(),
      seekBackward: () => this.skip(-SKIP_BACK_MS),
      seekForward: () => this.skip(SKIP_FORWARD_MS),
      seekTo: (sec: number) => {
        const s = this.scope;
        void this.seekTo(s.startMs + sec * 1000);
      },
    };
    // An episode has no chapters: previous/next track are cleared (lock screen shows -15/+30 only).
    if (kind === "episode") installMediaHandlers(common);
    else
      installMediaHandlers({
        ...common,
        previous: () => void this.previousChapter(),
        next: () => void this.nextChapter(),
      });
  }

  /** A feed's duration is a claim: once the element knows the real one, use it. */
  private adoptRealDuration(sec: number): void {
    const t = this.target;
    if (t?.targetType !== "episode" || !Number.isFinite(sec) || sec <= 0) return;
    const ms = Math.round(sec * 1000);
    if (t.durationMs > 0 && Math.abs(t.durationMs - ms) < 2000) return;
    t.durationMs = ms;
    const f = t.files[0];
    if (f) f.durationMs = ms;
  }

  private clearMetaTimer(): void {
    if (this.metaTimer) clearTimeout(this.metaTimer);
    this.metaTimer = null;
  }

  // ---- loading ----------------------------------------------------------------------------

  /** Load a book. Resumes from the freshest known position unless `startMs` is given. */
  async load(detail: ItemDetail, opts: LoadOptions = {}): Promise<void> {
    await this.loadTarget(bookTarget(detail), opts);
  }

  /** Load a podcast episode: the same spoken path as a book, with one file and no chapters. */
  async loadEpisode(
    ep: EpisodeDetail,
    opts: LoadOptions & { showCoverHash?: string | null } = {},
  ): Promise<void> {
    await this.loadTarget(episodeTarget(ep, opts.showCoverHash), opts);
  }

  /** Fetch the episode (or use a downloaded snapshot) and load it. */
  async loadEpisodeById(episodeId: string, opts: LoadOptions = {}): Promise<void> {
    let detail: EpisodeDetail | undefined;
    try {
      detail = await api.episode(episodeId);
    } catch (err) {
      if (!(err instanceof ApiError) || err.isNetwork)
        detail = episodeDownloads.recordOf(episodeId)?.snapshot.episode;
      else throw err;
    }
    if (!detail) throw new ApiError({ kind: "network", message: "Can't reach the server" });
    const rec = episodeDownloads.recordOf(episodeId);
    await this.loadEpisode(detail, { ...opts, showCoverHash: rec?.snapshot.coverHash });
  }

  private async loadTarget(target: SpokenTarget, opts: LoadOptions = {}): Promise<void> {
    const token = ++this.loadToken;
    // Starting a book or episode while music is loaded: the music engine flushes and lets go.
    if (playerMode.current === "music") playerMode.releaseMusic?.();
    playerMode.current = "book";
    // Another target (book or episode) is replaced: its progress is queued first, then Watch closes.
    if (this.target && this.target.id !== target.id) {
      this.writeProgress();
      await this.endWatch("switch");
    }
    const a = this.el();
    a.pause();
    this.releaseObjectUrl();
    this.stream = null;
    this.epStream = null;
    this.epVia = null;
    this.clearMetaTimer();
    this.error = null;
    this.retries = 0;
    this.lastEnded = false;
    this.listenedMs = 0;
    this.playStartedAt = null;
    this.target = target;
    this.resetSegments();
    this.installHandlers();
    this.loading = true;
    this.buffering = false;
    this.sleep = SLEEP_OFF;
    this.stopSleepTimer();
    // Each book keeps its own speed on this device (IndexedDB), a show likewise (`show:<id>`), falling
    // back to the device default (the last speed picked for any spoken item).
    const saved = await getBookSpeed(target.speedKey).catch(() => undefined);
    if (token !== this.loadToken) return;
    this.speed = saved ?? loadSpeed();
    a.volume = 1;

    let start = opts.startMs;
    if (start === undefined) start = await this.resumePosition(target);
    if (token !== this.loadToken) return;
    // A feed may not know an episode's duration: only clamp when it is known.
    this.positionMs =
      target.durationMs > 0 ? clamp(start, 0, target.durationMs) : Math.max(0, start);
    this.savedPositionMs = this.positionMs;
    this.playedSinceSave = false;
    this.wantPlay = !!opts.autoplay;
    await this.openAt(this.positionMs, token);
    if (token !== this.loadToken) return;
    this.loading = false;
    this.updateSession();
    if (opts.autoplay) await this.play();
  }

  /** Fetch the detail (or use a downloaded snapshot) and load it. */
  async loadById(itemId: string, opts: LoadOptions = {}): Promise<void> {
    let detail: ItemDetail | undefined;
    try {
      detail = await api.item(itemId);
    } catch (err) {
      if (!(err instanceof ApiError) || err.isNetwork) detail = downloads.recordOf(itemId)?.detail;
      else if (err.status === 404) {
        // Sermons are not books: their detail has its own route (playback is the same).
        try {
          detail = sermonAsItem(await api.sermon(itemId));
        } catch {
          throw err;
        }
      } else throw err;
    }
    if (!detail) throw new ApiError({ kind: "network", message: "Can't reach the server" });
    await this.load(detail, opts);
  }

  /** Freshest of: server progress, local store, queued write. Finished books restart from 0. */
  private async resumePosition(target: SpokenTarget): Promise<number> {
    const p = target.progress;
    const server = p
      ? { positionMs: p.positionMs, isFinished: p.isFinished, at: p.updatedAt }
      : null;
    const l = progressStore.get(target.id);
    const local = l
      ? { positionMs: l.positionMs, isFinished: l.isFinished, at: l.clientUpdatedAt }
      : null;
    const uid = session.userId;
    const q = uid ? await getQueuedProgress(uid, target.id).catch(() => undefined) : undefined;
    const queued = q
      ? {
          positionMs: q.body.positionMs,
          isFinished: q.body.isFinished,
          at: q.body.clientUpdatedAt,
        }
      : null;
    return freshestResume(server, local, queued);
  }

  /** Point the element at the file holding `bookMs`. */
  private async openAt(bookMs: number, token = this.loadToken): Promise<void> {
    const item = this.target;
    if (!item) return;
    const { fileIdx, offsetMs } = mapPosition(item.files, bookMs);
    this.fileIdx = fileIdx;
    const src = await this.sourceFor(fileIdx);
    if (token !== this.loadToken) return;
    if (!src) return;
    const a = this.el();
    this.pendingSeekSec = offsetMs / 1000;
    a.src = src;
    a.playbackRate = this.speed;
    a.load();
    this.armMetaTimer();
  }

  /**
   * An episode played straight from the publisher that gives no `loadedmetadata` within 12 s retries once
   * through the server proxy at the same position.
   */
  private armMetaTimer(): void {
    this.clearMetaTimer();
    if (this.target?.targetType !== "episode" || this.offlineSource) return;
    if (!canFallBackToProxy(this.epVia, this.proxyFor.has(this.target.id))) return;
    this.metaTimer = setTimeout(() => {
      this.metaTimer = null;
      void this.fallBackToProxy();
    }, this.metadataTimeoutMs);
  }

  /** One-time proxy fallback for the loaded episode. Returns false when it already happened. */
  private async fallBackToProxy(): Promise<boolean> {
    const t = this.target;
    if (t?.targetType !== "episode" || !canFallBackToProxy(this.epVia, this.proxyFor.has(t.id)))
      return false;
    this.proxyFor.add(t.id); // remembered for the session
    this.clearMetaTimer();
    const resume = this.wantPlay || this.playing;
    await this.openAt(this.positionMs);
    if (resume) await this.play();
    return true;
  }

  /** The episode's source: OPFS copy, else the stream endpoint's direct/presigned/proxy URL. */
  private async episodeSource(t: SpokenTarget): Promise<string | null> {
    if (episodeDownloads.isDownloaded(t.id)) {
      const f = await episodeFile(t.id).catch(() => null);
      if (f) {
        this.releaseObjectUrl();
        this.objectUrl = URL.createObjectURL(f);
        this.offlineSource = true;
        this.epVia = null;
        // The downloaded copy's file id is not recorded, so no range can be trusted for it (rule 2).
        this.resetSegments();
        return this.objectUrl;
      }
    }
    this.offlineSource = false;
    try {
      if (!this.epStream || streamNeedsRefresh(this.epStream.expiresAt, Date.now())) {
        this.epStream = await api.episodeStream(t.id);
        // A new stream may be a new copy of the episode: segments are re-read (cheap, ETag).
        void this.refreshSegments();
      }
    } catch (err) {
      this.fail(err);
      return null;
    }
    const pick = pickEpisodeSource(false, this.epStream, this.proxyFor.has(t.id));
    if (pick?.kind !== "url") return null;
    this.epVia = pick.via;
    return pick.url;
  }

  /** OPFS blob URL when downloaded, else a presigned stream URL. */
  private async sourceFor(fileIdx: number): Promise<string | null> {
    const item = this.target;
    const file = item?.files[fileIdx];
    if (!item || !file) return null;
    if (item.targetType === "episode") return this.episodeSource(item);
    if (downloads.isDownloaded(item.id)) {
      const f = await getFile(item.id, file.id).catch(() => null);
      if (f) {
        this.releaseObjectUrl();
        this.objectUrl = URL.createObjectURL(f);
        this.offlineSource = true;
        return this.objectUrl;
      }
    }
    this.offlineSource = false;
    try {
      if (!this.stream || streamNeedsRefresh(this.stream.expiresAt, Date.now())) {
        this.stream = await api.stream(item.id);
      }
    } catch (err) {
      this.fail(err);
      return null;
    }
    return this.stream.files.find((f) => f.fileId === file.id)?.url ?? null;
  }

  private releaseObjectUrl(): void {
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  private fail(err: unknown): void {
    this.loading = false;
    // A YouTube episode with no copy yet is not a playback failure: say what state it is in.
    const notReady = notReadyMessage(err);
    if (notReady) {
      const st = notReadyState(err);
      if (st && this.target) youtubeNotReady.set(this.target.id, st);
      this.error = notReady;
      return;
    }
    this.error =
      err instanceof ApiError && !err.isNetwork && err.status === 404
        ? `This ${this.target?.targetType === "episode" ? "episode" : "book"} is no longer available.`
        : "Can't play. Check your connection.";
    this.reportFailure(this.error, "stream", err);
  }

  /** The final user-facing error is set: tell the server once (not on each retry). */
  private reportFailure(userMessage: string, source: "stream" | "download", cause?: unknown): void {
    reportPlaybackFailure({
      userMessage,
      target: this.target?.targetType === "episode" ? "episode" : "book",
      source,
      media: this.audio?.error,
      cause,
    });
  }

  // ---- transport --------------------------------------------------------------------------

  async play(): Promise<void> {
    const a = this.el();
    if (!this.target) return;
    this.wantPlay = true;
    // Segments are re-read when playback resumes after a while: the episode's file may have changed.
    if (this.target.targetType === "episode" && Date.now() - this.segFetchedAt > SEGMENTS_STALE_MS)
      void this.refreshSegments();
    if (!a.src && !(await this.reopen())) return;
    if (this.watching && this.video) {
      await this.video.play().catch(() => undefined);
      return;
    }
    if (!this.offlineSource && this.streamExpiring()) {
      await this.refreshStream();
    }
    try {
      await a.play();
      this.error = null;
    } catch (err) {
      if (err instanceof DOMException && err.name === "NotAllowedError") {
        this.wantPlay = false;
        return;
      }
      if (!(err instanceof DOMException && err.name === "AbortError")) void this.onError();
    }
  }

  private async reopen(): Promise<boolean> {
    await this.openAt(this.positionMs);
    return !!this.audio?.src;
  }

  pause(): void {
    this.wantPlay = false;
    this.activeEl()?.pause();
  }

  /** True when the loaded target's presigned URL is near expiry (books: presigned; episodes: if any). */
  private streamExpiring(): boolean {
    const exp =
      this.target?.targetType === "episode" ? this.epStream?.expiresAt : this.stream?.expiresAt;
    return exp !== undefined && streamNeedsRefresh(exp, Date.now());
  }

  toggle(): void {
    if (this.playing) this.pause();
    else void this.play();
  }

  /** Seek to a book position (ms), switching files when needed. Keeps playing if it was. */
  async seekTo(bookMs: number): Promise<void> {
    const item = this.target;
    if (!item) return;
    const target =
      item.durationMs > 0
        ? clamp(Math.round(bookMs), 0, item.durationMs)
        : Math.max(0, Math.round(bookMs));
    const { fileIdx, offsetMs } = mapPosition(item.files, target);
    this.positionMs = target;
    const a = this.el();
    if (this.watching && this.video) {
      this.video.currentTime = offsetMs / 1000;
    } else if (fileIdx !== this.fileIdx || !a.src) {
      const wasPlaying = this.playing || this.wantPlay;
      await this.openAt(target);
      if (wasPlaying) await this.play();
    } else {
      if (!this.offlineSource && this.streamExpiring()) {
        await this.refreshStream();
      }
      a.currentTime = offsetMs / 1000;
    }
    this.writeProgress();
    this.updateSession();
  }

  skip(deltaMs: number): void {
    void this.seekTo(this.positionMs + deltaMs);
  }

  async previousChapter(): Promise<void> {
    await this.seekTo(previousChapterStart(this.chapters, this.positionMs));
  }
  async nextChapter(): Promise<void> {
    const n = nextChapterStart(this.chapters, this.positionMs);
    if (n !== null) await this.seekTo(n);
  }

  cycleSpeed(): void {
    this.setSpeed(nextSpeed(this.speed));
  }
  setSpeed(v: number): void {
    this.speed = v;
    if (this.audio) {
      this.audio.playbackRate = v;
      this.audio.preservesPitch = true;
    }
    try {
      localStorage.setItem(SPEED_KEY, String(v)); // the device default: last speed picked for any book
    } catch {
      // convenience only
    }
    if (this.video) this.video.playbackRate = v;
    // a book's own speed, or a show's (`show:<podcastId>`)
    if (this.target) void setBookSpeed(this.target.speedKey, v).catch(() => undefined);
    this.updateSession();
  }

  cycleSleep(): void {
    const mode: SleepMode = nextSleepMode(this.sleep.mode);
    const s = this.scope;
    const end = this.chapters.length > 0 ? s.endMs : null;
    this.sleep = sleepStart(mode, end);
    if (mode === "off") this.stopSleepTimer();
    else this.startSleepTimer();
  }

  private startSleepTimer(): void {
    if (this.sleepTimer) return;
    let last = Date.now();
    this.sleepTimer = setInterval(() => {
      const now = Date.now();
      const dt = now - last;
      last = now;
      const r = sleepTick(this.sleep, dt, this.playing, this.positionMs);
      this.sleep = r.state;
      if (r.fire) {
        this.stopSleepTimer();
        void this.fadeOutAndPause();
      }
    }, 1000);
  }
  private stopSleepTimer(): void {
    if (this.sleepTimer) clearInterval(this.sleepTimer);
    this.sleepTimer = null;
  }

  private async fadeOutAndPause(): Promise<void> {
    const a = this.activeEl();
    if (!a) return;
    const steps = 20;
    const reduce =
      typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reduce) {
      for (let i = steps - 1; i >= 0; i--) {
        a.volume = i / steps;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    this.pause();
    a.volume = 1;
  }

  /** Add a bookmark at the current position. */
  async addBookmark(note = ""): Promise<void> {
    const item = this.target;
    if (item?.targetType !== "book") return; // bookmarks are book-only in this phase
    await syncRuntime.upsertBookmark(item.id, crypto.randomUUID(), this.positionMs, note);
    toast.show(`Bookmark added at ${formatClock(this.positionMs)}`);
  }

  async jumpToBookmark(positionMs: number): Promise<void> {
    await this.seekTo(positionMs);
    await this.play();
  }

  // ---- overlay ----------------------------------------------------------------------------

  openFull(): void {
    if ((!this.target && playerMode.current !== "music") || this.expanded) return;
    this.expanded = true;
    try {
      history.pushState({ player: true }, "");
    } catch {
      // ignore
    }
  }
  /** Close via the UI (not Back). */
  closeFull(): void {
    if (!this.expanded) return;
    this.expanded = false;
    if (history.state?.player) history.back();
  }
  /** Browser Back popped the player's history entry. */
  onPopState(): void {
    this.expanded = false;
  }

  /** Restore the last-played book, paused, from the server's first continue-listening item. */
  async restoreLast(): Promise<void> {
    if (this.target || playerMode.current === "music") return;
    try {
      const home = await api.home();
      progressStore.applySummaries([
        ...home.continueListening.filter(
          (i): i is ItemSummary | EpisodeSummary => i.kind !== "sermon",
        ),
        ...home.recentlyAdded.filter((i): i is ItemSummary => i.kind === "book"),
      ]);
      applySermonProgress(home.continueListening.flatMap((i) => (i.kind === "sermon" ? [i] : [])));
      progressStore.applySummaries(home.newEpisodes);
      const first = home.continueListening[0];
      if (first?.kind === "episode") await this.loadEpisodeById(first.id, { autoplay: false });
      else if (first) await this.loadById(first.id, { autoplay: false });
    } catch {
      // offline or signed out: the dock stays empty
    }
  }

  /** Unload on sign-out. */
  unload(): void {
    this.loadToken++;
    this.writeProgress();
    void this.endWatch("switch");
    this.clearMetaTimer();
    this.audio?.pause();
    if (this.audio) this.audio.removeAttribute("src");
    this.releaseObjectUrl();
    this.target = null;
    this.resetSegments();
    this.epStream = null;
    this.proxyFor.clear();
    this.handlersFor = null;
    this.playing = false;
    this.expanded = false;
    this.stopProgressTimer();
    this.stopSleepTimer();
    clearMediaSession();
  }

  /** The other-device offer: called with winning rows after a sync. */
  onSyncWinners(rows: ProgressRow[]): void {
    const item = this.target;
    if (!item || this.playing) return; // never jump while playing
    const row = rows.find((r) => r.targetId === item.id);
    if (!row || row.isFinished) return;
    const local = progressStore.get(item.id);
    if (local && local.clientUpdatedAt >= row.clientUpdatedAt) return;
    if (Math.abs(row.positionMs - this.positionMs) < 30_000) return;
    const pos = row.positionMs;
    toast.show(`Continue from ${formatClock(pos)} (other device)?`, {
      ms: 10_000,
      action: { label: "Continue", run: () => void this.seekTo(pos) },
    });
  }

  // ---- element events ---------------------------------------------------------------------

  private onPlay(): void {
    this.playing = true;
    this.playedSinceSave = true;
    this.playStartedAt = Date.now();
    this.startProgressTimer();
    if (this.sleep.mode !== "off") this.startSleepTimer();
    setPlaybackState("playing");
  }

  private onPause(): void {
    this.accumulateListened();
    this.playing = false;
    this.buffering = false;
    this.stopProgressTimer();
    this.writeProgress();
    setPlaybackState("paused");
  }

  private onTime(): void {
    const a = this.activeEl();
    if (!a || !this.target) return;
    // A new src resets the element to 0 before `loadedmetadata` applies the pending seek: that 0 is
    // not the listener's position.
    if (a === this.audio && this.pendingSeekSec !== null) return;
    this.positionMs = bookPosition(this.target.files, this.fileIdx, a.currentTime);
    this.updatePositionState();
    this.checkSkip(a);
  }

  private onSeeked(): void {
    this.onTime();
    this.skipTracker.userSeeked(this.positionMs);
    this.writeProgress();
  }

  // ---- skip segments (YOUTUBE-ADSKIP-SPEC 7) ---------------------------------------------

  private resetSegments(): void {
    this.skipTracker.clear();
    this.segEtag = null;
    this.segFetchedAt = 0;
    this.skipBusy = false;
    this.segments = [];
    this.activeSegment = null;
  }

  private syncSegments(): void {
    this.segments = this.skipTracker.segments;
    this.activeSegment = this.skipTracker.active(this.positionMs);
  }

  /** Fetch (or revalidate) the segments of the loaded episode. Best effort: failures skip nothing. */
  async refreshSegments(force = false): Promise<void> {
    const t = this.target;
    if (t?.targetType !== "episode" || this.offlineSource) return;
    const id = t.id;
    let tag: string | null = null;
    try {
      const r = await api.episodeSegments(id, {
        etag: force ? null : this.segEtag,
        onEtag: (x) => (tag = x),
      });
      if (this.target?.id !== id || this.offlineSource) return;
      this.segFetchedAt = Date.now();
      if (r) {
        this.skipTracker.set(r);
        this.segEtag = tag;
      }
      // Ranges belong to one file: a stream playing a different file than the segments describe gets none.
      if (!segmentsApply(this.epStream?.fileId, this.skipTracker.fileId)) {
        this.skipTracker.clear();
        this.segEtag = null;
      }
      this.syncSegments();
    } catch {
      // offline or a server hiccup: keep what we have
    }
  }

  private checkSkip(a: HTMLMediaElement): void {
    if (this.target?.targetType !== "episode" || this.skipTracker.segments.length === 0) {
      if (this.activeSegment) this.activeSegment = null;
      return;
    }
    const seg = this.skipTracker.active(this.positionMs);
    if ((seg?.id ?? null) !== (this.activeSegment?.id ?? null)) this.activeSegment = seg;
    if (this.skipBusy || a.seeking || a.paused) return;
    const hit = this.skipTracker.tick(this.positionMs);
    if (!hit) return;
    this.skipBusy = true;
    setTimeout(() => {
      this.skipBusy = false;
    }, 800);
    const { segment } = hit;
    void this.seekTo(hit.toMs);
    toast.show(`Skipped ${SKIP_TOAST_NOUN[segment.category]}.`, {
      ms: SKIP_TOAST_MS,
      action: {
        label: "Undo",
        run: () => {
          this.skipTracker.allow(segment.id);
          void this.seekTo(segment.startMs);
        },
      },
    });
  }

  /** The "Skip sponsor" button: seek to the end of the segment. */
  skipSegment(seg: EpisodeSegment): void {
    void this.seekTo(this.skipTracker.buttonTarget(seg));
  }

  /** "Turn off this segment": gone for this member at once, with an Undo. */
  async turnOffSegment(seg: EpisodeSegment): Promise<void> {
    try {
      await api.flagSegment(seg.id, { kind: "off" });
    } catch (err) {
      toast.show(
        err instanceof ApiError && err.isNetwork
          ? "You're offline"
          : "Couldn't turn it off. Try again.",
      );
      return;
    }
    this.skipTracker.remove(seg.id);
    this.syncSegments();
    toast.show("Segment turned off.", {
      ms: SKIP_TOAST_MS,
      action: {
        label: "Undo",
        run: () => {
          void api
            .unflagSegment(seg.id)
            .then(() => this.refreshSegments(true))
            .catch(() => toast.show("Couldn't undo. Try again."));
        },
      },
    });
  }

  /** "Not an ad / wrong place": a report, which also hides the segment for this member. */
  async reportSegment(seg: EpisodeSegment, reason?: SegmentFlagPut["reason"]): Promise<void> {
    try {
      await api.flagSegment(seg.id, reason ? { kind: "report", reason } : { kind: "report" });
    } catch (err) {
      toast.show(
        err instanceof ApiError && err.isNetwork
          ? "You're offline"
          : "Couldn't send the report. Try again.",
      );
      return;
    }
    this.skipTracker.remove(seg.id);
    this.syncSegments();
    toast.show("Thanks. That segment is hidden for you.");
  }

  private async onEnded(): Promise<void> {
    const item = this.target;
    if (!item) return;
    this.accumulateListened();
    if (this.fileIdx < item.files.length - 1) {
      const next = this.fileIdx + 1;
      this.fileIdx = next;
      const src = await this.sourceFor(next);
      if (!src || !this.audio) return;
      this.pendingSeekSec = 0;
      this.audio.src = src;
      this.audio.playbackRate = this.speed;
      void this.audio.play().catch(() => undefined);
      return;
    }
    this.lastEnded = true;
    this.playing = false;
    this.positionMs = item.durationMs;
    this.writeProgress();
  }

  private armStall(): void {
    if (this.stallTimer || !this.playing) return;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (this.playing || this.wantPlay) void this.onError();
    }, STALL_MS);
  }
  private clearStall(): void {
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.stallTimer = null;
  }

  /** Playback error: refresh the presigned URL, swap src, resume at the same position. */
  private async onError(): Promise<void> {
    if (this.offlineSource) {
      this.error = "Can't play this download. Remove it and download again.";
      this.reportFailure(this.error, "download");
      return;
    }
    // An episode played from the publisher gets one retry through the server proxy, same position.
    if (await this.fallBackToProxy()) return;
    if (this.retries >= MAX_STREAM_RETRIES) {
      this.error = "Can't play. Check your connection.";
      this.reportFailure(this.error, "stream");
      return;
    }
    this.retries++;
    await new Promise((r) => setTimeout(r, streamRetryDelay(this.retries)));
    const resume = this.wantPlay;
    if (await this.refreshStream()) {
      await this.openAt(this.positionMs);
      if (resume) await this.play();
    } else if (this.retries >= MAX_STREAM_RETRIES) {
      this.error = "Can't play. Check your connection.";
      this.reportFailure(this.error, "stream");
    } else {
      void this.onError();
    }
  }

  private async refreshStream(): Promise<boolean> {
    const item = this.target;
    if (!item) return false;
    if (item.targetType === "episode") {
      try {
        this.epStream = await api.episodeStream(item.id);
        void this.refreshSegments();
        const pick = pickEpisodeSource(false, this.epStream, this.proxyFor.has(item.id));
        const url = pick?.kind === "url" ? pick.url : null;
        if (url && this.audio && this.audio.src !== url) {
          this.pendingSeekSec = this.audio.currentTime;
          const was = !this.audio.paused;
          this.audio.src = url;
          this.audio.playbackRate = this.speed;
          if (was) void this.audio.play().catch(() => undefined);
        }
        return true;
      } catch {
        return false;
      }
    }
    try {
      this.stream = await api.stream(item.id);
      const url = this.stream.files.find((f) => f.fileId === item.files[this.fileIdx]?.id)?.url;
      if (url && this.audio && this.audio.src !== url) {
        const t = this.audio.currentTime;
        const was = !this.audio.paused;
        this.pendingSeekSec = t;
        this.audio.src = url;
        this.audio.playbackRate = this.speed;
        if (was) void this.audio.play().catch(() => undefined);
      }
      return true;
    } catch {
      return false;
    }
  }

  // ---- progress ---------------------------------------------------------------------------

  private accumulateListened(): void {
    if (this.playStartedAt !== null) {
      this.listenedMs += Date.now() - this.playStartedAt;
      this.playStartedAt = this.playing ? Date.now() : null;
    }
  }

  private startProgressTimer(): void {
    if (this.progressTimer) return;
    this.progressTimer = setInterval(() => this.writeProgress(), PROGRESS_EVERY_MS);
  }
  private stopProgressTimer(): void {
    if (this.progressTimer) clearInterval(this.progressTimer);
    this.progressTimer = null;
  }

  /** Queue a progress write (IndexedDB first, then sync). */
  writeProgress(): void {
    void this.flushProgress();
  }

  /** Like `writeProgress`, resolving once the write is in the IndexedDB queue (not the network). */
  private async flushProgress(): Promise<void> {
    const item = this.target;
    if (!item || this.loading) return;
    // The server needs a duration above 0; the element reports the real one on loadedmetadata.
    if (item.durationMs <= 0) return;
    if (this.playing) this.accumulateListened();
    const moved =
      this.savedPositionMs === null || Math.abs(this.positionMs - this.savedPositionMs) >= 1000;
    const idle = !this.playing && !this.playedSinceSave && !this.lastEnded;
    if (idle && !moved && this.listenedMs === 0) return;
    this.savedPositionMs = this.positionMs;
    this.playedSinceSave = this.playing;
    const listened = this.listenedMs;
    this.listenedMs = 0;
    if (this.playStartedAt !== null) this.playStartedAt = Date.now();
    this.lastWriteAt = Date.now();
    const write = syncRuntime.recordProgress(
      item.id,
      {
        positionMs: this.positionMs,
        durationMs: item.durationMs,
        isFinished: isFinishedAt(this.positionMs, item.durationMs, this.lastEnded),
        listenedMs: listened,
        streamed: !this.offlineSource,
        clientUpdatedAt: this.lastWriteAt,
      },
      item.targetType,
    );
    this.lastEnded = false;
    await write;
  }

  /**
   * Mixed listening rule 1: music is about to take the element. Write the book's progress exactly as
   * on pause (queue write awaited, immediate flush attempt), cancel the sleep timer, restore rate and
   * volume, free the blob URL, drop the book's Media Session handlers, and unload the book. The book
   * is not resumed afterwards: it comes back through Home or Book detail.
   */
  async suspendForMusic(): Promise<void> {
    const item = this.target;
    if (item) {
      this.loadToken++; // cancel any load in flight
      await this.flushProgress().catch(() => undefined);
      void syncRuntime.flush().catch(() => undefined);
    }
    this.stopSleepTimer();
    this.sleep = SLEEP_OFF;
    this.stopProgressTimer();
    this.clearStall();
    const a = this.audio;
    if (a) {
      a.pause();
      a.playbackRate = 1;
      a.volume = 1;
    }
    this.releaseObjectUrl();
    this.clearMetaTimer();
    await this.endWatch("switch");
    this.handlersInstalled = false;
    this.handlersFor = null;
    this.buffering = false;
    this.target = null;
    this.stream = null;
    this.epStream = null;
    this.playing = false;
    this.loading = false;
    this.error = null;
    this.playStartedAt = null;
    this.listenedMs = 0;
    playerMode.current = "music";
  }

  // ---- media session ----------------------------------------------------------------------

  private updateSession(): void {
    const item = this.target;
    if (!item) return;
    const s = this.scope;
    if (item.targetType === "episode") {
      // title = episode, artist = album = the show, artwork = the show's cover
      setMetadata({
        title: item.title,
        artist: item.subtitle,
        album: item.subtitle,
        artworkUrl: this.coverFull,
      });
    } else {
      setMetadata({
        title: s.title ?? item.title,
        artist: item.subtitle,
        album: item.title,
        artworkUrl: this.coverFull,
      });
    }
    this.updatePositionState();
  }

  // ---- Watch (4b.6) -----------------------------------------------------------------------

  /** The `<video>` display surface, created on first use. The overlay mounts it. */
  videoElement(): HTMLVideoElement {
    if (this.video) return this.video;
    const v = document.createElement("video");
    v.playsInline = true;
    v.controls = true;
    v.preload = "auto";
    const live = (fn: () => void) => () => {
      if (playerMode.current === "book" && this.watching) fn();
    };
    v.addEventListener(
      "play",
      live(() => this.onPlay()),
    );
    v.addEventListener(
      "pause",
      live(() => this.onPause()),
    );
    v.addEventListener(
      "timeupdate",
      live(() => this.onTime()),
    );
    v.addEventListener(
      "seeked",
      live(() => this.onSeeked()),
    );
    v.addEventListener(
      "ended",
      live(() => {
        void this.onEnded();
        void this.endWatch("ended");
      }),
    );
    v.addEventListener(
      "loadedmetadata",
      live(() => {
        void this.watchMachine?.onVideoMetadata();
      }),
    );
    v.addEventListener("leavepictureinpicture", () => {
      if (this.watching) void this.endWatch("pip-left");
    });
    v.addEventListener(
      "error",
      live(() => {
        // The proxy is the one fallback for a video that will not play directly.
        void this.retryWatchViaProxy();
      }),
    );
    this.video = v;
    return v;
  }

  private machine(): WatchMachine {
    if (this.watchMachine) return this.watchMachine;
    const audio = this.el();
    const video = this.videoElement();
    this.watchMachine = new WatchMachine({
      audio: audio as unknown as MediaLike,
      video: video as unknown as MediaLike,
      toast: (m) => toast.show(m),
      audioHasSource: () => !!audio.getAttribute("src") || !!audio.src,
      reopenAudio: async (sec) => {
        this.positionMs = Math.round(sec * 1000);
        await this.openAt(this.positionMs);
      },
      onChange: (s) => {
        this.watching = s === "video";
        if (s === "video") {
          video.playbackRate = this.speed;
          this.installPiPAction();
        }
      },
    });
    return this.watchMachine;
  }

  private installPiPAction(): void {
    try {
      const ms = (
        navigator as unknown as {
          mediaSession?: { setActionHandler(a: string, h: (() => void) | null): void };
        }
      ).mediaSession;
      ms?.setActionHandler(
        "enterpictureinpicture",
        () => void this.machine().enterPictureInPicture(),
      );
    } catch {
      // optional
    }
  }

  /** The URL Watch should play, or null when there is none. Downloaded video wins, then `watch`. */
  async watchUrl(): Promise<string | null> {
    const t = this.target;
    if (t?.targetType !== "episode" || t.mediaKind !== "video") return null;
    const rec = episodeDownloads.recordOf(t.id);
    if (rec?.status === "complete") {
      if (rec.audioOnly) return null;
      const f = await episodeFile(t.id).catch(() => null);
      if (!f) return null;
      if (this.videoUrl) URL.revokeObjectURL(this.videoUrl);
      this.videoUrl = URL.createObjectURL(f);
      return this.videoUrl;
    }
    try {
      if (!this.epStream) this.epStream = await api.episodeStream(t.id);
    } catch {
      return null;
    }
    const w = this.epStream.watch;
    if (!w) return null;
    return this.proxyFor.has(t.id) ? this.epStream.fallbackUrl : w.url;
  }

  /** Watch tapped: hand the position to the video element and show the overlay. */
  async startWatch(): Promise<boolean> {
    if (this.watching) return true;
    const url = await this.watchUrl();
    if (!url) {
      toast.show("Video isn't available");
      return false;
    }
    this.writeProgress();
    return this.machine().open(url);
  }

  /** Back to audio (Close, Back, PiP closed, video ended, another target loaded). */
  async endWatch(
    reason: "close" | "back" | "pip-left" | "ended" | "switch" = "close",
  ): Promise<void> {
    if (!this.watching || !this.watchMachine) return;
    const wasPlaying = this.video ? !this.video.paused : false;
    const r = await this.watchMachine.close(reason);
    if (!r) return;
    this.watching = false;
    this.positionMs = Math.round(r.positionSec * 1000);
    if (reason !== "switch") {
      this.wantPlay = wasPlaying && reason !== "ended";
      this.writeProgress();
    }
    this.updateSession();
  }

  private async retryWatchViaProxy(): Promise<void> {
    const t = this.target;
    if (!t || this.proxyFor.has(t.id) || !this.video || !this.epStream) return;
    this.proxyFor.add(t.id);
    const sec = this.video.currentTime;
    this.video.src = this.epStream.fallbackUrl;
    this.video.currentTime = sec;
    void this.video.play().catch(() => undefined);
  }

  private updatePositionState(): void {
    const s = this.scope;
    setPositionState(s.durationMs / 1000, s.positionMs / 1000, this.speed);
  }
}

export const player = new Player();
