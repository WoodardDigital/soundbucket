/**
 * The upload manager (PHASE5-SPEC 5b.3). One instance lives for the whole app (the root layout owns it),
 * so navigating away never stops an upload. Nothing is persisted: the `File` handles live in memory and
 * the resume story after a reload is "choose the same files again" (`resume.ts`).
 *
 * A batch is one server session: create it, send parts (at most 2 in flight, in file order), `complete`,
 * then poll until the session and its scan are terminal.
 */
import type { CreateUploadRequest, UploadFile, UploadHints, UploadSession } from "@soundbucket/api";
import { ApiError, api as realApi, signalUnauthorized } from "../api/client";
import { errorMessage, quotaMessage, READ_ONLY_TEXT, rejectMessage } from "../api/messages";
import { session as sessionStore } from "../auth/session.svelte";
import { chunkCount, chunkRange, missingParts } from "./chunker";
import { uploadHooks } from "./hooks";
import { putPart as realPutPart } from "./part-client";
import { matchFiles, needsBytes } from "./resume";

export const MAX_IN_FLIGHT = 2;
export const BACKOFF_MS = [1000, 2000, 4000];

export type FilePhase =
  | "waiting"
  | "uploading"
  | "checking"
  | "added"
  | "failed"
  | "cancelled"
  | "skipped";
export type BatchPhase =
  | "creating"
  | "uploading"
  | "completing"
  | "complete"
  | "partial"
  | "failed"
  | "aborted"
  | "expired";

export type FileView = {
  id: string;
  name: string;
  kind: "audio" | "cover";
  size: number;
  chunkCount: number;
  phase: FilePhase;
  rejectCode: string | null;
  folder: string | null;
  itemId: string | null;
  partsDone: number;
  bytesSent: number;
  /** Set when `phase` is `failed`. */
  error: string | null;
  retryable: boolean;
  /** Removed by the user: not rendered. */
  hidden: boolean;
};

export type BatchView = {
  id: string;
  libraryId: string;
  libraryName: string;
  libraryKind: "book" | "music" | "sermon";
  label: string;
  phase: BatchPhase;
  scan: UploadSession["scan"];
  error: string | null;
  files: FileView[];
};

export type StartResult = { ok: true; id: string } | { ok: false; message: string; code: string };

export interface UploadDeps {
  api: Pick<
    typeof realApi,
    "createUpload" | "upload" | "completeUpload" | "abortUpload" | "cancelUploadFile"
  >;
  putPart: typeof realPutPart;
  refreshMe: () => Promise<void>;
  unauthorized: () => void;
  isOnline: () => boolean;
}

const defaultDeps: UploadDeps = {
  api: realApi,
  putPart: realPutPart,
  refreshMe: () => sessionStore.refreshMe(),
  unauthorized: signalUnauthorized,
  isOnline: () => (typeof navigator === "undefined" ? true : navigator.onLine),
};

type FileRt = {
  blob: Blob | null;
  done: Set<number>;
  queue: number[];
  inflight: Map<number, AbortController>;
  sent: Map<number, number>;
  attempts: Map<number, number>;
  /** Backoff or Retry-After timers that will put a part back on the queue. */
  waiting: number;
  failed: boolean;
  cancelled: boolean;
  /** Failed for a network reason: `online` retries it by itself. */
  networkFailed: boolean;
};
type BatchRt = {
  files: Map<string, FileRt>;
  polls: number;
  timer: ReturnType<typeof setTimeout> | null;
};

const TERMINAL: BatchPhase[] = ["complete", "partial", "failed", "aborted", "expired"];

function toFileView(f: UploadFile): FileView {
  return {
    id: f.id,
    name: f.name,
    kind: f.kind,
    size: f.size,
    chunkCount: f.chunkCount,
    phase: "waiting",
    rejectCode: f.rejectCode,
    folder: f.folder,
    itemId: f.itemId,
    partsDone: f.receivedParts?.length ?? 0,
    bytesSent: 0,
    error: null,
    retryable: false,
    hidden: false,
  };
}

export class UploadManager {
  batches = $state<BatchView[]>([]);
  /** `paused`: offline (resumes by itself) or auth (resumes after sign-in). */
  paused = $state<null | "offline" | "auth">(null);
  /** Set when the server said storage is read-only: everything stopped. */
  stopped = $state<null | "read_only">(null);
  /** Text for the aria-live region. */
  announcement = $state("");
  /** Bumped whenever a session ends, so "Your uploads" can reload. */
  finishedTick = $state(0);

  private readonly rt = new Map<string, BatchRt>();
  private inflight = 0;
  private guarded = false;
  private wakeLock: { release(): Promise<void> } | null = null;
  private readonly deps: UploadDeps;

  constructor(deps: UploadDeps = defaultDeps) {
    this.deps = deps;
    if (!deps.isOnline()) this.paused = "offline";
  }

  // ---- reading -------------------------------------------------------------------------------

  /** True while bytes are moving or about to. */
  get active(): boolean {
    return this.batches.some((b) => b.phase === "creating" || b.phase === "uploading");
  }
  get hasFinished(): boolean {
    return this.batches.some((b) => TERMINAL.includes(b.phase));
  }
  batch(id: string): BatchView | undefined {
    return this.batches.find((b) => b.id === id);
  }

  // ---- starting ------------------------------------------------------------------------------

  async start(input: {
    library: { id: string; name: string; kind: "book" | "music" | "sermon" };
    files: File[];
    hints?: UploadHints;
    label: string;
  }): Promise<StartResult> {
    if (this.stopped) return { ok: false, code: "storage_read_only", message: READ_ONLY_TEXT };
    const body: CreateUploadRequest = {
      libraryId: input.library.id,
      files: input.files.map((f) => ({ name: f.name, size: f.size })),
    };
    if (input.hints && Object.keys(input.hints).length > 0) body.hints = input.hints;
    let created: UploadSession;
    try {
      created = await this.deps.api.createUpload(body);
    } catch (err) {
      if (err instanceof ApiError && err.code === "storage_read_only") this.stopAll();
      const code = err instanceof ApiError ? err.code : "unknown";
      return { ok: false, code, message: errorMessage(err) };
    }
    const match = matchFiles(created, input.files);
    this.adopt(created, match.matched, input.library, input.label);
    return { ok: true, id: created.id };
  }

  /** Continue a session from before a reload with the files the user chose again. */
  async resumeSession(
    sessionId: string,
    chosen: File[],
    library: { id: string; name: string; kind: "book" | "music" | "sermon" },
    label: string,
  ): Promise<{ ok: true; unmatched: File[] } | { ok: false; message: string }> {
    let fresh: UploadSession;
    try {
      fresh = await this.deps.api.upload(sessionId);
    } catch (err) {
      return { ok: false, message: errorMessage(err) };
    }
    const match = matchFiles(fresh, chosen);
    if (match.matched.size === 0) {
      return {
        ok: false,
        message: "None of those files match this upload. Choose the same files.",
      };
    }
    this.adopt(fresh, match.matched, library, label);
    return { ok: true, unmatched: match.unmatched };
  }

  /** Show a session the server already holds (for example one that is `completing`) and follow it. */
  follow(
    s: UploadSession,
    library: { id: string; name: string; kind: "book" | "music" | "sermon" },
    label: string,
  ): void {
    if (this.batch(s.id)) return;
    this.adopt(s, new Map(), library, label);
  }

  private adopt(
    s: UploadSession,
    blobs: Map<string, File>,
    library: { id: string; name: string; kind: "book" | "music" | "sermon" },
    label: string,
  ): void {
    this.drop(s.id);
    const view: BatchView = {
      id: s.id,
      libraryId: s.libraryId,
      libraryName: library.name,
      libraryKind: library.kind,
      label,
      phase: s.status === "open" ? "uploading" : (s.status as BatchPhase),
      scan: s.scan,
      error: null,
      files: s.files.map(toFileView),
    };
    const rt: BatchRt = { files: new Map(), polls: 0, timer: null };
    this.rt.set(s.id, rt);
    this.batches.push(view);
    const live = this.batches[this.batches.length - 1] as BatchView;
    for (const f of live.files) {
      const sf = s.files.find((x) => x.id === f.id) as UploadFile;
      this.applyServerFile(f, sf);
      if (live.phase === "uploading" && needsBytes(sf)) {
        const blob = blobs.get(f.id) ?? null;
        if (!blob) {
          f.phase = "skipped";
          continue;
        }
        const count = sf.chunkCount || chunkCount(sf.size, s.chunkBytes);
        const done = new Set(sf.receivedParts ?? []);
        rt.files.set(f.id, {
          blob,
          done,
          queue: missingParts(count, [...done]),
          inflight: new Map(),
          sent: new Map(),
          attempts: new Map(),
          waiting: 0,
          failed: false,
          cancelled: false,
          networkFailed: false,
        });
        f.partsDone = done.size;
        f.bytesSent = this.bytesDone(sf.size, s.chunkBytes, done);
        f.phase = done.size >= count ? "checking" : "waiting";
      }
    }
    this.chunkBytesOf.set(s.id, s.chunkBytes);
    // Drive libraries send 1: a failed part is re-sent in order, so one part per file in flight (6b.5)
    this.perFileCapOf.set(s.id, s.maxParallelParts ?? Number.POSITIVE_INFINITY);
    this.guards();
    if (live.phase === "completing") this.schedulePoll(s.id);
    else if (live.phase === "uploading") {
      this.pump();
      this.maybeComplete(s.id);
    }
  }

  private readonly chunkBytesOf = new Map<string, number>();
  private readonly perFileCapOf = new Map<string, number>();

  private bytesDone(size: number, chunkBytes: number, done: Set<number>): number {
    let n = 0;
    for (const p of done) n += chunkRange(size, chunkBytes, p).length;
    return n;
  }

  // ---- scheduling ----------------------------------------------------------------------------

  private pump(): void {
    if (this.paused || this.stopped) return;
    while (this.inflight < MAX_IN_FLIGHT) {
      const task = this.nextTask();
      if (!task) break;
      void this.runPart(task.batch, task.file, task.rt, task.n);
    }
  }

  private nextTask() {
    for (const batch of this.batches) {
      if (batch.phase !== "uploading") continue;
      const brt = this.rt.get(batch.id);
      if (!brt) continue;
      for (const file of batch.files) {
        const rt = brt.files.get(file.id);
        if (!rt?.blob || rt.failed || rt.cancelled || file.hidden) continue;
        if (rt.inflight.size >= (this.perFileCapOf.get(batch.id) ?? Number.POSITIVE_INFINITY)) {
          continue;
        }
        const n = rt.queue.shift();
        if (n !== undefined) return { batch, file, rt, n };
      }
    }
    return null;
  }

  private async runPart(batch: BatchView, file: FileView, rt: FileRt, n: number): Promise<void> {
    const chunkBytes = this.chunkBytesOf.get(batch.id) as number;
    const ctrl = new AbortController();
    rt.inflight.set(n, ctrl);
    this.inflight++;
    file.phase = "uploading";
    const range = chunkRange(file.size, chunkBytes, n);
    let ok = false;
    try {
      await this.deps.putPart({
        url: `/api/uploads/${encodeURIComponent(batch.id)}/files/${encodeURIComponent(file.id)}/parts/${n}`,
        body: (rt.blob as Blob).slice(range.start, range.end),
        signal: ctrl.signal,
        onProgress: (loaded) => {
          rt.sent.set(n, loaded);
          this.updateBytes(file, rt, chunkBytes);
        },
      });
      ok = true;
    } catch (err) {
      this.onPartError(batch, file, rt, n, err);
    } finally {
      rt.inflight.delete(n);
      rt.sent.delete(n);
      this.inflight--;
    }
    if (ok) {
      rt.done.add(n);
      file.partsDone = rt.done.size;
      this.updateBytes(file, rt, chunkBytes);
      if (rt.done.size >= file.chunkCount) {
        file.phase = "checking";
        file.bytesSent = file.size;
      }
    }
    this.pump();
    this.maybeComplete(batch.id);
    this.guards();
  }

  private updateBytes(file: FileView, rt: FileRt, chunkBytes: number): void {
    let n = this.bytesDone(file.size, chunkBytes, rt.done);
    for (const [part, loaded] of rt.sent) if (!rt.done.has(part)) n += loaded;
    file.bytesSent = Math.min(file.size, n);
  }

  private requeue(rt: FileRt, n: number): void {
    if (!rt.queue.includes(n) && !rt.done.has(n)) {
      rt.queue.push(n);
      rt.queue.sort((a, b) => a - b);
    }
  }

  private later(batchId: string, rt: FileRt, ms: number, fn: () => void): void {
    rt.waiting++;
    setTimeout(() => {
      rt.waiting--;
      fn();
      this.pump();
      this.maybeComplete(batchId);
    }, ms);
  }

  private onPartError(batch: BatchView, file: FileView, rt: FileRt, n: number, err: unknown): void {
    if (rt.cancelled || file.hidden) return;
    if (err instanceof DOMException && err.name === "AbortError") {
      // Aborted by a pause or a failure elsewhere: the part goes back, no attempt used.
      if (!rt.failed) this.requeue(rt, n);
      return;
    }
    if (!(err instanceof ApiError)) {
      this.failFile(file, rt, "The upload failed.", false);
      return;
    }
    if (err.isNetwork) {
      if (this.paused === "offline" || !this.deps.isOnline()) {
        this.requeue(rt, n);
        return;
      }
      this.retryOrFail(batch.id, file, rt, n, true);
      return;
    }
    if (err.status === 401) {
      this.paused = "auth";
      this.requeue(rt, n);
      this.deps.unauthorized();
      return;
    }
    if (err.status === 409 && err.code === "storage_read_only") {
      this.stopAll();
      return;
    }
    if (err.status === 429) {
      this.later(batch.id, rt, (err.retryAfterSec ?? 5) * 1000, () => this.requeue(rt, n));
      return;
    }
    if (err.status === 413 && err.code === "quota_exceeded") {
      batch.error = quotaMessage(err.details);
      this.failFile(file, rt, batch.error, false);
      return;
    }
    if (err.status >= 500 || err.status === 408 || err.code === "part_corrupt") {
      this.retryOrFail(batch.id, file, rt, n, true);
      return;
    }
    this.failFile(file, rt, errorMessage(err), false);
  }

  private retryOrFail(
    batchId: string,
    file: FileView,
    rt: FileRt,
    n: number,
    network: boolean,
  ): void {
    const used = rt.attempts.get(n) ?? 0;
    if (used >= BACKOFF_MS.length) {
      rt.networkFailed = network;
      this.failFile(file, rt, "Connection lost", true);
      return;
    }
    rt.attempts.set(n, used + 1);
    this.later(batchId, rt, BACKOFF_MS[used] as number, () => {
      if (!rt.failed && !rt.cancelled) this.requeue(rt, n);
    });
  }

  private failFile(file: FileView, rt: FileRt, text: string, retryable: boolean): void {
    rt.failed = true;
    rt.queue = [];
    for (const c of rt.inflight.values()) c.abort();
    file.phase = "failed";
    file.error = text;
    file.retryable = retryable;
    this.announcement = `${file.name}: ${text}`;
  }

  // ---- user actions --------------------------------------------------------------------------

  /** Retry a failed file: ask the server what it holds and send only what is missing. */
  async retryFile(batchId: string, fileId: string): Promise<void> {
    const batch = this.batch(batchId);
    const brt = this.rt.get(batchId);
    const file = batch?.files.find((f) => f.id === fileId);
    const rt = brt?.files.get(fileId);
    if (!batch || !file || !rt?.failed) return;
    let fresh: UploadSession;
    try {
      fresh = await this.deps.api.upload(batchId);
    } catch (err) {
      file.error = errorMessage(err);
      return;
    }
    const sf = fresh.files.find((f) => f.id === fileId);
    if (!sf || !needsBytes(sf)) {
      if (sf) this.applyServerFile(file, sf);
      return;
    }
    rt.done = new Set(sf.receivedParts ?? []);
    rt.queue = missingParts(file.chunkCount, [...rt.done]);
    rt.attempts.clear();
    rt.failed = false;
    rt.networkFailed = false;
    file.error = null;
    file.retryable = false;
    file.partsDone = rt.done.size;
    file.phase = "waiting";
    this.updateBytes(file, rt, this.chunkBytesOf.get(batchId) as number);
    this.pump();
    this.guards();
  }

  /** Cancel one file (server side too) or hide a rejected one. */
  async removeFile(batchId: string, fileId: string): Promise<void> {
    const batch = this.batch(batchId);
    const file = batch?.files.find((f) => f.id === fileId);
    if (!batch || !file) return;
    const rt = this.rt.get(batchId)?.files.get(fileId);
    const serverTerminal = ["added", "cancelled"].includes(file.phase) || file.rejectCode !== null;
    if (rt) {
      rt.cancelled = true;
      rt.queue = [];
      for (const c of rt.inflight.values()) c.abort();
    }
    if (!serverTerminal && batch.phase === "uploading") {
      try {
        await this.deps.api.cancelUploadFile(batchId, fileId);
      } catch {
        // already gone on the server, or the network is down: the row is hidden regardless
      }
      file.phase = "cancelled";
    }
    file.hidden = true;
    this.maybeComplete(batchId);
    this.pump();
    this.guards();
  }

  /** Discard a whole session. */
  async discard(batchId: string): Promise<void> {
    const brt = this.rt.get(batchId);
    if (brt) {
      for (const rt of brt.files.values()) {
        rt.cancelled = true;
        rt.queue = [];
        for (const c of rt.inflight.values()) c.abort();
      }
      if (brt.timer) clearTimeout(brt.timer);
    }
    try {
      await this.deps.api.abortUpload(batchId);
    } catch {
      // gone already
    }
    this.drop(batchId);
    this.guards();
  }

  clearFinished(): void {
    for (const b of [...this.batches]) if (TERMINAL.includes(b.phase)) this.drop(b.id);
  }

  private drop(id: string): void {
    this.batches = this.batches.filter((b) => b.id !== id);
    const brt = this.rt.get(id);
    if (brt?.timer) clearTimeout(brt.timer);
    this.rt.delete(id);
    this.chunkBytesOf.delete(id);
    this.perFileCapOf.delete(id);
  }

  // ---- connectivity and sign-in --------------------------------------------------------------

  setOnline(online: boolean): void {
    if (!online) {
      if (this.paused === null) this.paused = "offline";
      for (const brt of this.rt.values()) {
        for (const rt of brt.files.values()) for (const c of rt.inflight.values()) c.abort();
      }
      return;
    }
    if (this.paused === "offline") this.paused = null;
    // Files that gave up on a dead connection start again by themselves.
    for (const [batchId, brt] of this.rt) {
      for (const [fileId, rt] of brt.files) {
        if (rt.failed && rt.networkFailed) void this.retryFile(batchId, fileId);
      }
    }
    this.pump();
  }

  /** Call after the user signs in again. */
  onSignedIn(): void {
    if (this.paused === "auth") {
      this.paused = null;
      this.pump();
    }
    for (const b of this.batches) if (b.phase === "completing") this.schedulePoll(b.id, 0);
  }

  private stopAll(): void {
    this.stopped = "read_only";
    for (const brt of this.rt.values()) {
      for (const rt of brt.files.values()) {
        rt.queue = [];
        for (const c of rt.inflight.values()) c.abort();
      }
    }
    for (const b of this.batches) {
      if (b.phase === "uploading" || b.phase === "creating") {
        b.error = READ_ONLY_TEXT;
        b.phase = "failed";
      }
    }
    this.guards();
    void this.deps.refreshMe();
  }

  // ---- completing and polling ----------------------------------------------------------------

  private maybeComplete(batchId: string): void {
    const batch = this.batch(batchId);
    const brt = this.rt.get(batchId);
    if (!batch || !brt || batch.phase !== "uploading" || this.stopped) return;
    let uploaded = 0;
    for (const f of batch.files) {
      const rt = brt.files.get(f.id);
      if (!rt || f.hidden || f.phase === "cancelled") continue; // nothing to wait for
      if (rt.failed) return; // the user retries or removes it first
      if (rt.waiting > 0 || rt.inflight.size > 0 || rt.queue.length > 0) return;
      if (rt.done.size < f.chunkCount) return;
      uploaded++;
    }
    if (this.paused) return;
    const anyServerSide = batch.files.some((f) => f.phase === "added" || f.phase === "checking");
    if (uploaded === 0 && !anyServerSide) {
      void this.discard(batchId);
      return;
    }
    batch.phase = "completing";
    void this.complete(batchId);
  }

  private async complete(batchId: string): Promise<void> {
    const batch = this.batch(batchId);
    if (!batch) return;
    try {
      const s = await this.deps.api.completeUpload(batchId);
      this.merge(batch, s);
    } catch (err) {
      if (err instanceof ApiError && err.code === "storage_read_only") {
        this.stopAll();
        return;
      }
      if (err instanceof ApiError && err.status === 401) this.paused = "auth";
      // Network or other trouble: the session is still `open` on the server, so ask again later.
      if (err instanceof ApiError && !err.isNetwork && err.status >= 400 && err.status < 500) {
        batch.phase = "failed";
        batch.error = errorMessage(err);
        this.finish(batch);
        return;
      }
    }
    this.guards();
    this.schedulePoll(batchId);
  }

  private schedulePoll(batchId: string, delay?: number): void {
    const brt = this.rt.get(batchId);
    if (!brt) return;
    if (brt.timer) clearTimeout(brt.timer);
    brt.polls++;
    const ms = delay ?? (brt.polls <= 5 ? 2000 : 5000);
    brt.timer = setTimeout(() => void this.poll(batchId), ms);
  }

  private async poll(batchId: string): Promise<void> {
    const batch = this.batch(batchId);
    if (!batch) return;
    try {
      const s = await this.deps.api.upload(batchId);
      this.merge(batch, s);
      // `completing` on the server but still `open` locally means the complete call never landed.
      if (s.status === "open" && batch.phase === "completing") {
        void this.complete(batchId);
        return;
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        batch.phase = "failed";
        batch.error = "This upload is no longer on the server.";
        this.finish(batch);
        return;
      }
    }
    if (TERMINAL.includes(batch.phase) && !this.scanPending(batch)) {
      this.finish(batch);
      return;
    }
    this.schedulePoll(batchId);
  }

  private scanPending(b: BatchView): boolean {
    return b.scan === "pending" || b.scan === "running";
  }

  private finish(batch: BatchView): void {
    const brt = this.rt.get(batch.id);
    if (brt?.timer) clearTimeout(brt.timer);
    const added = batch.files.filter((f) => f.phase === "added").length;
    this.announcement =
      batch.phase === "complete"
        ? `${batch.label}: ${added} ${added === 1 ? "file" : "files"} added`
        : `${batch.label}: finished with problems`;
    this.finishedTick++;
    this.guards();
    void this.deps.refreshMe();
  }

  private applyServerFile(view: FileView, sf: UploadFile): void {
    view.rejectCode = sf.rejectCode;
    view.folder = sf.folder;
    view.itemId = sf.itemId;
    switch (sf.status) {
      case "committed":
        view.phase = "added";
        view.partsDone = view.chunkCount;
        view.bytesSent = view.size;
        break;
      case "rejected":
        view.phase = "failed";
        view.error = rejectMessage(sf.rejectCode);
        view.retryable = false;
        break;
      case "cancelled":
      case "expired":
        view.phase = "cancelled";
        break;
      case "uploaded":
      case "verifying":
        view.phase = "checking";
        view.partsDone = view.chunkCount;
        view.bytesSent = view.size;
        break;
    }
  }

  private merge(batch: BatchView, s: UploadSession): void {
    for (const sf of s.files) {
      const view = batch.files.find((f) => f.id === sf.id);
      if (view) this.applyServerFile(view, sf);
    }
    batch.scan = s.scan;
    if (s.status !== "open") batch.phase = s.status as BatchPhase;
  }

  // ---- side effects while uploading ----------------------------------------------------------

  /** Remove the page guards (tests, and a manager that is being thrown away). */
  dispose(): void {
    for (const brt of this.rt.values()) {
      if (brt.timer) clearTimeout(brt.timer);
      for (const rt of brt.files.values()) {
        rt.cancelled = true;
        for (const c of rt.inflight.values()) c.abort();
      }
    }
    this.batches = [];
    this.rt.clear();
    this.inflight = 0;
    this.paused = null;
    this.stopped = null;
    this.guards();
  }

  private readonly onBeforeUnload = (e: BeforeUnloadEvent): void => {
    e.preventDefault();
    e.returnValue = "";
  };
  private readonly onVisible = (): void => {
    if (document.visibilityState === "visible" && this.guarded) void this.requestWakeLock();
  };

  private async requestWakeLock(): Promise<void> {
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> };
      };
      if (!nav.wakeLock) return;
      this.wakeLock = await nav.wakeLock.request("screen");
    } catch {
      // not allowed (battery saver, background tab): uploads still run
    }
  }

  private guards(): void {
    if (typeof window === "undefined") return;
    const need = this.active && !this.stopped;
    if (need && !this.guarded) {
      this.guarded = true;
      window.addEventListener("beforeunload", this.onBeforeUnload);
      document.addEventListener("visibilitychange", this.onVisible);
      void this.requestWakeLock();
    } else if (!need && this.guarded) {
      this.guarded = false;
      window.removeEventListener("beforeunload", this.onBeforeUnload);
      document.removeEventListener("visibilitychange", this.onVisible);
      void this.wakeLock?.release().catch(() => {});
      this.wakeLock = null;
    }
  }
}

export const uploads = new UploadManager();
uploadHooks.onSignedIn = () => uploads.onSignedIn();
uploadHooks.setOnline = (online) => uploads.setOnline(online);
