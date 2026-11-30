import { beforeEach, describe, expect, it } from "vitest";
import { album, track } from "../testing/music-fixtures";
import { bodyResponse, bytes, FakeDir } from "../testing/opfs-fake";
import { parseBgId } from "./bgfetch-sw";
import {
  getMusicDownload,
  type MusicDownloadRecord,
  putMusicDownload,
  resetDbForTests,
} from "./idb";
import {
  bgIdMusic,
  handleMusicBgAbort,
  handleMusicBgFail,
  handleMusicBgSuccess,
  parseBgIdMusic,
  trackIdFromUrl,
} from "./music-bgfetch-sw";
import { setRootProvider } from "./opfs";

function rec(sizes: number[], over: Partial<MusicDownloadRecord> = {}): MusicDownloadRecord {
  const tracks = sizes.map((size, i) => track({ id: `t${i + 1}`, size }));
  return {
    userId: "u1",
    kind: "album",
    targetId: "a1",
    status: "downloading",
    via: "bgfetch",
    files: tracks.map((t) => ({ trackId: t.id, size: t.size, bytesDone: 0, done: false })),
    snapshot: album("a1", tracks),
    bytesTotal: sizes.reduce((a, b) => a + b, 0),
    addedAt: 1,
    ...over,
  };
}

function reg(id: string, parts: { trackId: string; data: Uint8Array }[], failureReason?: string) {
  return {
    id,
    failureReason,
    matchAll: async () =>
      parts.map((p) => ({
        request: { url: `https://x.test/api/tracks/${p.trackId}/download?bg=1` },
        responseReady: Promise.resolve(bodyResponse(p.data, { status: 200 })),
      })),
  };
}

let root: FakeDir;
beforeEach(async () => {
  await resetDbForTests();
  indexedDB.deleteDatabase("soundbucket");
  root = new FakeDir();
  setRootProvider(async () => root);
});

describe("ids", () => {
  it("round-trips dl:<userId>:<kind>:<targetId>:<n> and does not collide with book ids", () => {
    const id = bgIdMusic("u1", "playlist", "p9", 3);
    expect(id).toBe("dl:u1:playlist:p9:3");
    expect(parseBgIdMusic(id)).toEqual({
      userId: "u1",
      kind: "playlist",
      targetId: "p9",
      batch: 3,
    });
    expect(parseBgId(id)).toBeNull(); // the book parser ignores music registrations
    expect(parseBgIdMusic("dl:u1:b1:2")).toBeNull(); // and vice versa
    expect(trackIdFromUrl("https://x.test/api/tracks/t%201/download?bg=1")).toBe("t 1");
    expect(trackIdFromUrl("https://x.test/api/items/b/files/f/download")).toBeNull();
  });
});

describe("handlers resolve the record in the musicDownloads store", () => {
  it("success: writes tracks to tracks/<trackId>, marks done and completes", async () => {
    await putMusicDownload(rec([1000, 1500]));
    let covers = 0;
    await handleMusicBgSuccess(
      {
        waitUntil: () => {},
        registration: reg(bgIdMusic("u1", "album", "a1", 0), [
          { trackId: "t1", data: bytes(1000) },
          { trackId: "t2", data: bytes(1500, 2) },
        ]),
      },
      {
        prefetchCovers: async () => {
          covers++;
        },
      },
    );
    const r = await getMusicDownload("u1", "album", "a1");
    expect(r?.status).toBe("complete");
    expect(r?.files.every((f) => f.done)).toBe(true);
    expect(root.read("tracks/t1")?.length).toBe(1000);
    expect(root.read("tracks/t2")?.length).toBe(1500);
    expect(covers).toBe(1);
  });

  it("success with a size mismatch records an error and leaves no partial file", async () => {
    await putMusicDownload(rec([1000]));
    await handleMusicBgSuccess({
      waitUntil: () => {},
      registration: reg(bgIdMusic("u1", "album", "a1", 0), [{ trackId: "t1", data: bytes(900) }]),
    });
    const r = await getMusicDownload("u1", "album", "a1");
    expect(r?.status).toBe("error");
    expect(root.read("tracks/t1")).toBeNull();
    expect(root.read("tracks/t1.part")).toBeNull();
  });

  it("success with more batches left starts the next one, else falls back to foreground", async () => {
    await putMusicDownload(rec([100, 100, 100, 100, 100, 100]));
    const parts = ["t1", "t2", "t3", "t4"].map((t) => ({ trackId: t, data: bytes(100) }));
    const started: number[] = [];
    await handleMusicBgSuccess(
      { waitUntil: () => {}, registration: reg(bgIdMusic("u1", "album", "a1", 0), parts) },
      {
        startNextBatch: async (_r, n) => {
          started.push(n);
          return true;
        },
      },
    );
    expect(started).toEqual([1]);
    expect((await getMusicDownload("u1", "album", "a1"))?.status).toBe("downloading");

    await handleMusicBgSuccess({
      waitUntil: () => {},
      registration: reg(bgIdMusic("u1", "album", "a1", 0), []),
    });
    const r = await getMusicDownload("u1", "album", "a1");
    expect(r).toMatchObject({ status: "queued", via: "foreground" });
  });

  it("a registration for a removed record is ignored", async () => {
    await handleMusicBgSuccess({
      waitUntil: () => {},
      registration: reg(bgIdMusic("u1", "playlist", "gone", 0), [
        { trackId: "t1", data: bytes(10) },
      ]),
    });
    expect(root.read("tracks/t1")).toBeNull();
  });

  it("works for a playlist record too", async () => {
    await putMusicDownload(rec([500], { kind: "playlist", targetId: "p1" }));
    await handleMusicBgSuccess({
      waitUntil: () => {},
      registration: reg(bgIdMusic("u1", "playlist", "p1", 0), [
        { trackId: "t1", data: bytes(500) },
      ]),
    });
    expect((await getMusicDownload("u1", "playlist", "p1"))?.status).toBe("complete");
  });

  it("fail and abort update the record and drop partial files", async () => {
    await putMusicDownload(rec([100]));
    await handleMusicBgFail({
      waitUntil: () => {},
      registration: reg(bgIdMusic("u1", "album", "a1", 0), [], "quota-exceeded"),
    });
    const failed = await getMusicDownload("u1", "album", "a1");
    expect(failed?.status).toBe("error");
    expect(failed?.error).toBeTruthy();

    await putMusicDownload(rec([100]));
    await handleMusicBgAbort({
      waitUntil: () => {},
      registration: reg(bgIdMusic("u1", "album", "a1", 0), []),
    });
    expect(await getMusicDownload("u1", "album", "a1")).toMatchObject({
      status: "paused",
      note: "Cancelled",
    });
  });
});
