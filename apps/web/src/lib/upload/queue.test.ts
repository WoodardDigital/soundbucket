import type { UploadSession } from "@soundbucket/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { type UploadDeps, UploadManager } from "./queue.svelte";

type Call = {
  fileId: string;
  n: number;
  size: number;
  signal: AbortSignal;
  ok: () => void;
  fail: (e: unknown) => void;
};

const LIB = { id: "l1", name: "Classics", kind: "book" as const };

function mkSession(
  files: { name: string; size: number }[],
  over: Partial<UploadSession> = {},
): UploadSession {
  return {
    id: "s1",
    libraryId: "l1",
    status: "open",
    chunkBytes: 10,
    declaredBytes: files.reduce((s, f) => s + f.size, 0),
    createdAt: 0,
    updatedAt: 0,
    expiresAt: 0,
    hints: {},
    scan: null,
    files: files.map((f, i) => ({
      id: `f${i + 1}`,
      name: f.name,
      kind: "audio" as const,
      size: f.size,
      chunkCount: Math.ceil(f.size / 10),
      status: "pending" as const,
      rejectCode: null,
      folder: null,
      itemId: null,
    })),
    ...over,
  };
}

const file = (name: string, size: number) => new File([new Uint8Array(size)], name);
const http = (
  status: number,
  code: string,
  extra: Partial<ConstructorParameters<typeof ApiError>[0]> = {},
) => new ApiError({ kind: "http", status, code, ...extra });
const netErr = () => new ApiError({ kind: "network" });

let calls: Call[];
let deps: UploadDeps;
let online: boolean;
let mgr: UploadManager;

function setup(created?: UploadSession) {
  calls = [];
  online = true;
  deps = {
    api: {
      createUpload: vi.fn(async () => created ?? mkSession([{ name: "a.mp3", size: 25 }])),
      upload: vi.fn(async () => created ?? mkSession([{ name: "a.mp3", size: 25 }])),
      completeUpload: vi.fn(async () =>
        mkSession([{ name: "a.mp3", size: 25 }], { status: "completing" }),
      ),
      abortUpload: vi.fn(async () => undefined),
      cancelUploadFile: vi.fn(async () => undefined),
    },
    putPart: vi.fn(
      (o) =>
        new Promise((resolve, reject) => {
          const m = /files\/([^/]+)\/parts\/(\d+)/.exec(o.url);
          const call: Call = {
            fileId: m?.[1] as string,
            n: Number(m?.[2]),
            size: o.body.size,
            signal: o.signal as AbortSignal,
            ok: () => resolve({ part: Number(m?.[2]), bytes: o.body.size }),
            fail: reject,
          };
          o.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
          calls.push(call);
        }),
    ) as unknown as UploadDeps["putPart"],
    refreshMe: vi.fn(async () => undefined),
    unauthorized: vi.fn(),
    isOnline: () => online,
  };
  mgr = new UploadManager(deps);
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const live = () => calls.filter((c) => !c.signal.aborted);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  mgr?.dispose();
  vi.useRealTimers();
});

describe("upload manager", () => {
  it("creates the session with the chosen files and hints, then sends parts in order", async () => {
    setup();
    const r = await mgr.start({
      library: LIB,
      files: [file("a.mp3", 25)],
      hints: { title: "Moby-Dick" },
      label: "Moby-Dick",
    });
    expect(r.ok).toBe(true);
    expect(deps.api.createUpload).toHaveBeenCalledWith({
      libraryId: "l1",
      files: [{ name: "a.mp3", size: 25 }],
      hints: { title: "Moby-Dick" },
    });
    await settle();
    expect(calls.map((c) => c.n)).toEqual([1, 2]);
    expect(calls.map((c) => c.size)).toEqual([10, 10]);
    expect(mgr.batches[0]?.files[0]?.phase).toBe("uploading");
  });

  it("never has more than 2 parts in flight, across files", async () => {
    setup(
      mkSession([
        { name: "a.mp3", size: 30 },
        { name: "b.mp3", size: 30 },
      ]),
    );
    await mgr.start({ library: LIB, files: [file("a.mp3", 30), file("b.mp3", 30)], label: "x" });
    await settle();
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.fileId === "f1")).toBe(true);
    calls[0]?.ok();
    await settle();
    expect(calls).toHaveLength(3);
    expect(calls.filter((c) => !c.signal.aborted).length).toBe(3); // 1 finished, 2 in flight
    // file order: all of a before b
    calls[1]?.ok();
    calls[2]?.ok();
    await settle();
    expect(calls.map((c) => `${c.fileId}:${c.n}`).slice(0, 4)).toEqual([
      "f1:1",
      "f1:2",
      "f1:3",
      "f2:1",
    ]);
  });

  it("completes, polls until the scan is done and refreshes me", async () => {
    setup(mkSession([{ name: "a.mp3", size: 10 }]));
    await mgr.start({ library: LIB, files: [file("a.mp3", 10)], label: "Book" });
    await settle();
    calls[0]?.ok();
    await settle();
    expect(deps.api.completeUpload).toHaveBeenCalledWith("s1");
    expect(mgr.batches[0]?.phase).toBe("completing");

    const running = mkSession([{ name: "a.mp3", size: 10 }], {
      status: "complete",
      scan: "running",
    });
    const done = mkSession([{ name: "a.mp3", size: 10 }], { status: "complete", scan: "done" });
    done.files[0] = {
      ...done.files[0],
      status: "committed",
      itemId: "book1",
      folder: "A/B/",
    } as never;
    (deps.api.upload as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(running)
      .mockResolvedValue(done);
    await vi.advanceTimersByTimeAsync(2000);
    expect(mgr.batches[0]?.phase).toBe("complete");
    expect(mgr.batches[0]?.scan).toBe("running");
    await vi.advanceTimersByTimeAsync(5000);
    expect(mgr.batches[0]?.scan).toBe("done");
    expect(mgr.batches[0]?.files[0]).toMatchObject({ phase: "added", itemId: "book1" });
    expect(deps.refreshMe).toHaveBeenCalled();
    expect(mgr.finishedTick).toBe(1);
    expect(mgr.announcement).toContain("1 file added");
  });

  it("retries a failing part 3 times with 1, 2, 4 s backoff, then fails with Retry", async () => {
    setup(mkSession([{ name: "a.mp3", size: 10 }]));
    await mgr.start({ library: LIB, files: [file("a.mp3", 10)], label: "x" });
    await settle();
    calls[0]?.fail(netErr());
    await settle();
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    calls[1]?.fail(http(502, "part_corrupt"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(3);
    calls[2]?.fail(http(503, "storage_error"));
    await vi.advanceTimersByTimeAsync(3999);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(4);
    calls[3]?.fail(netErr());
    await settle();
    const f = mgr.batches[0]?.files[0];
    expect(f).toMatchObject({ phase: "failed", error: "Connection lost", retryable: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(4);
    expect(deps.api.completeUpload).not.toHaveBeenCalled();
  });

  it("waits Retry-After on 429 without using an attempt", async () => {
    setup(mkSession([{ name: "a.mp3", size: 10 }]));
    await mgr.start({ library: LIB, files: [file("a.mp3", 10)], label: "x" });
    await settle();
    calls[0]?.fail(http(429, "too_many_uploads", { retryAfterSec: 3 }));
    await vi.advanceTimersByTimeAsync(2999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    // four more 429s never fail the file
    for (let i = 1; i <= 4; i++) {
      calls[i]?.fail(http(429, "too_many_uploads", { retryAfterSec: 1 }));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(mgr.batches[0]?.files[0]?.phase).toBe("uploading");
  });

  it("Retry asks the server for receivedParts and sends only what is missing", async () => {
    setup(mkSession([{ name: "a.mp3", size: 50 }]));
    await mgr.start({ library: LIB, files: [file("a.mp3", 50)], label: "x" });
    await settle();
    calls[0]?.ok();
    await settle();
    // part 1 done; every other part keeps failing until the file gives up
    let seen = 0;
    for (let round = 0; round < 30 && mgr.batches[0]?.files[0]?.phase !== "failed"; round++) {
      for (const c of calls.slice(seen)) c.fail(netErr());
      seen = calls.length;
      await vi.advanceTimersByTimeAsync(4000);
    }
    expect(mgr.batches[0]?.files[0]?.phase).toBe("failed");
    const before = calls.length;
    const held = mkSession([{ name: "a.mp3", size: 50 }]);
    held.files[0] = { ...held.files[0], status: "uploading", receivedParts: [1, 2, 3] } as never;
    (deps.api.upload as ReturnType<typeof vi.fn>).mockResolvedValue(held);
    await mgr.retryFile("s1", "f1");
    await settle();
    const fresh = calls.slice(before).map((c) => c.n);
    expect(fresh).toEqual([4, 5]);
    expect(mgr.batches[0]?.files[0]?.partsDone).toBe(3);
    expect(mgr.batches[0]?.files[0]?.phase).toBe("uploading");
  });

  it("pauses on offline, aborts in-flight parts and resumes on online", async () => {
    setup(mkSession([{ name: "a.mp3", size: 30 }]));
    await mgr.start({ library: LIB, files: [file("a.mp3", 30)], label: "x" });
    await settle();
    expect(calls).toHaveLength(2);
    mgr.setOnline(false);
    await settle();
    expect(mgr.paused).toBe("offline");
    expect(calls.every((c) => c.signal.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(2);
    expect(mgr.batches[0]?.files[0]?.phase).not.toBe("failed");
    mgr.setOnline(true);
    await settle();
    expect(mgr.paused).toBeNull();
    expect(calls.slice(2).map((c) => c.n)).toEqual([1, 2]);
  });

  it("auto-resumes a file that failed on a dead connection when the browser comes back online", async () => {
    setup(mkSession([{ name: "a.mp3", size: 10 }]));
    await mgr.start({ library: LIB, files: [file("a.mp3", 10)], label: "x" });
    await settle();
    let seen = 0;
    for (let round = 0; round < 5 && mgr.batches[0]?.files[0]?.phase !== "failed"; round++) {
      for (const c of calls.slice(seen)) c.fail(netErr());
      seen = calls.length;
      await vi.advanceTimersByTimeAsync(4000);
    }
    expect(mgr.batches[0]?.files[0]?.phase).toBe("failed");
    const before = calls.length;
    mgr.setOnline(true);
    await settle();
    expect(calls.length).toBe(before + 1);
    expect(mgr.batches[0]?.files[0]?.phase).toBe("uploading");
  });

  it("pauses on 401, signals sign-in and continues after sign-in", async () => {
    setup(mkSession([{ name: "a.mp3", size: 20 }]));
    await mgr.start({ library: LIB, files: [file("a.mp3", 20)], label: "x" });
    await settle();
    calls[0]?.fail(http(401, "unauthorized"));
    await settle();
    expect(deps.unauthorized).toHaveBeenCalledTimes(1);
    expect(mgr.paused).toBe("auth");
    const n = calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(n);
    mgr.onSignedIn();
    await settle();
    expect(mgr.paused).toBeNull();
    expect(live().length).toBeGreaterThan(0);
    expect(calls[n]?.n).toBe(1);
  });

  it("stops everything on storage_read_only", async () => {
    setup(
      mkSession([
        { name: "a.mp3", size: 30 },
        { name: "b.mp3", size: 30 },
      ]),
    );
    await mgr.start({ library: LIB, files: [file("a.mp3", 30), file("b.mp3", 30)], label: "x" });
    await settle();
    calls[0]?.fail(http(409, "storage_read_only"));
    await settle();
    expect(mgr.stopped).toBe("read_only");
    expect(calls.every((c) => c.signal.aborted || c === calls[0])).toBe(true);
    expect(deps.refreshMe).toHaveBeenCalled();
    const n = calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(n);
    const again = await mgr.start({ library: LIB, files: [file("c.mp3", 5)], label: "y" });
    expect(again).toMatchObject({ ok: false, code: "storage_read_only" });
    expect(deps.api.createUpload).toHaveBeenCalledTimes(1);
  });

  it("start maps a read-only refusal at session creation", async () => {
    setup();
    (deps.api.createUpload as ReturnType<typeof vi.fn>).mockRejectedValue(
      http(409, "storage_read_only"),
    );
    const r = await mgr.start({ library: LIB, files: [file("a.mp3", 5)], label: "x" });
    expect(r).toMatchObject({ ok: false, code: "storage_read_only" });
    expect(mgr.stopped).toBe("read_only");
    expect(mgr.batches).toHaveLength(0);
  });

  it("start shows the caller's numbers on quota_exceeded", async () => {
    setup();
    const e = http(413, "quota_exceeded");
    e.details = { maxBytes: 100e6, usedBytes: 90e6, reservedBytes: 0, requestedBytes: 50e6 };
    (deps.api.createUpload as ReturnType<typeof vi.fn>).mockRejectedValue(e);
    const r = await mgr.start({ library: LIB, files: [file("a.mp3", 5)], label: "x" });
    expect(r).toMatchObject({ ok: false, code: "quota_exceeded" });
    expect((r as { message: string }).message).toBe(
      "Not enough storage allowance. You have 10 MB free; these files need 50 MB.",
    );
  });

  it("one failed file never blocks the others; completing waits until it is removed", async () => {
    setup(
      mkSession([
        { name: "a.mp3", size: 10 },
        { name: "b.mp3", size: 10 },
      ]),
    );
    await mgr.start({ library: LIB, files: [file("a.mp3", 10), file("b.mp3", 10)], label: "x" });
    await settle();
    expect(calls.map((c) => c.fileId)).toEqual(["f1", "f2"]);
    calls[0]?.fail(http(400, "bad_part_size"));
    calls[1]?.ok();
    await settle();
    const [a, b] = mgr.batches[0]?.files ?? [];
    expect(a).toMatchObject({ phase: "failed", retryable: false });
    expect(b?.phase).toBe("checking");
    expect(deps.api.completeUpload).not.toHaveBeenCalled();
    await mgr.removeFile("s1", "f1");
    await settle();
    expect(deps.api.cancelUploadFile).toHaveBeenCalledWith("s1", "f1");
    expect(deps.api.completeUpload).toHaveBeenCalledWith("s1");
  });

  it("resumes a session from receivedParts using the files chosen again", async () => {
    const held = mkSession([
      { name: "a.mp3", size: 50 },
      { name: "b.mp3", size: 10 },
    ]);
    held.files[0] = { ...held.files[0], status: "uploading", receivedParts: [1, 2, 4] } as never;
    setup(held);
    const r = await mgr.resumeSession(
      "s1",
      [file("a.mp3", 50), file("b.mp3", 10), file("other.mp3", 3)],
      LIB,
      "Resumed",
    );
    expect(r).toMatchObject({ ok: true });
    expect((r as { unmatched: File[] }).unmatched.map((f) => f.name)).toEqual(["other.mp3"]);
    await settle();
    expect(calls.map((c) => `${c.fileId}:${c.n}`)).toEqual(["f1:3", "f1:5"]);
    expect(mgr.batches[0]?.files[0]?.partsDone).toBe(3);
  });

  it("refuses a resume when no chosen file matches", async () => {
    setup(mkSession([{ name: "a.mp3", size: 50 }]));
    const r = await mgr.resumeSession("s1", [file("a.mp3", 49)], LIB, "x");
    expect(r.ok).toBe(false);
    expect(mgr.batches).toHaveLength(0);
  });

  it("follows a completing session without sending bytes", async () => {
    const s = mkSession([{ name: "a.mp3", size: 10 }], { status: "completing" });
    setup(s);
    mgr.follow(s, LIB, "Book");
    await settle();
    expect(calls).toHaveLength(0);
    expect(mgr.batches[0]?.phase).toBe("completing");
    await vi.advanceTimersByTimeAsync(2000);
    expect(deps.api.upload).toHaveBeenCalled();
  });

  it("clears finished batches only", async () => {
    setup(mkSession([{ name: "a.mp3", size: 10 }]));
    await mgr.start({ library: LIB, files: [file("a.mp3", 10)], label: "x" });
    expect(mgr.hasFinished).toBe(false);
    mgr.clearFinished();
    expect(mgr.batches).toHaveLength(1);
    const b = mgr.batches[0];
    if (b) b.phase = "complete";
    expect(mgr.hasFinished).toBe(true);
    mgr.clearFinished();
    expect(mgr.batches).toHaveLength(0);
  });

  it("discard aborts the session on the server", async () => {
    setup(mkSession([{ name: "a.mp3", size: 20 }]));
    await mgr.start({ library: LIB, files: [file("a.mp3", 20)], label: "x" });
    await settle();
    await mgr.discard("s1");
    expect(deps.api.abortUpload).toHaveBeenCalledWith("s1");
    expect(mgr.batches).toHaveLength(0);
    expect(calls.every((c) => c.signal.aborted)).toBe(true);
  });

  it("warns before unload while uploading and stops when idle", async () => {
    setup(mkSession([{ name: "a.mp3", size: 10 }]));
    await mgr.start({ library: LIB, files: [file("a.mp3", 10)], label: "x" });
    await settle();
    const ev = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    calls[0]?.ok();
    await settle();
    const after = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });
});
