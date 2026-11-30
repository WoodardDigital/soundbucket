import { describe, expect, it, vi } from "vitest";
import { bodyResponse, bytes, FakeDir } from "../testing/opfs-fake";
import {
  backoffMs,
  DownloadError,
  downloadFile,
  type FgDeps,
  networkGate,
  planResume,
} from "./foreground";
import {
  fileSize,
  finalizePart,
  openPartWritable,
  partName,
  removePart,
  setRootProvider,
} from "./opfs";

function setup(quota?: { left: number }) {
  const root = new FakeDir(quota);
  setRootProvider(async () => root);
  return root;
}

const deps = (fetchImpl: FgDeps["fetch"]): FgDeps => ({
  fetch: fetchImpl,
  partSize: async (i, f) => (await fileSize(i, partName(f))) ?? 0,
  openPart: async (i, f, append) => ({ writable: (await openPartWritable(i, f, append)).writable }),
  finalize: finalizePart,
  removePart,
  sleep: async () => {},
});

const file = (size: number) => ({ fileId: "f0", size, bytesDone: 0, done: false });

describe("planResume", () => {
  it("fresh, resume with Range and If-Range, complete, and restart when the part is too big", () => {
    expect(planResume(0, 100, undefined)).toEqual({ action: "fresh", headers: {} });
    expect(planResume(40, 100, '"e1"')).toEqual({
      action: "resume",
      start: 40,
      headers: { Range: "bytes=40-", "If-Range": '"e1"' },
    });
    expect(planResume(40, 100, undefined)).toMatchObject({ headers: { Range: "bytes=40-" } });
    expect(planResume(100, 100, "e")).toEqual({ action: "complete" });
    expect(planResume(120, 100, "e")).toEqual({ action: "fresh", headers: {} });
  });
});

describe("backoffMs and networkGate", () => {
  it("1 s doubling to a 30 s cap", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(backoffMs)).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000,
    ]);
  });
  it("Wi-Fi only gating is best effort", () => {
    expect(networkGate(true, { type: "cellular" })).toBe("wifi");
    expect(networkGate(true, { type: "wifi" })).toBe("ok");
    expect(networkGate(true, undefined)).toBe("ok");
    expect(networkGate(true, { saveData: true })).toBe("savedata");
    expect(networkGate(false, { type: "cellular" })).toBe("ok");
  });
});

describe("downloadFile", () => {
  it("downloads to OPFS, verifies the size and renames the .part file", async () => {
    const root = setup();
    const data = bytes(3500);
    const seen: number[] = [];
    const n = await downloadFile(
      deps(async () => bodyResponse(data, { status: 200, headers: { ETag: '"x"' } })),
      { itemId: "b1", file: file(3500), url: "/d", onBytes: (b) => seen.push(b) },
    );
    expect(n).toBe(3500);
    expect(root.read("books/b1/f0")).toEqual(data);
    expect(root.list("books/b1")).toEqual(["f0"]);
    expect(seen.at(-1)).toBe(3500);
  });

  it("resumes with Range from the .part size and appends on 206", async () => {
    const root = setup();
    const data = bytes(3000);
    const dir = await root.getDirectoryHandle("books", { create: true });
    const item = await dir.getDirectoryHandle("b1", { create: true });
    const part = await item.getFileHandle("f0.part", { create: true });
    const w = await part.createWritable();
    await w.write(data.slice(0, 1200) as Uint8Array<ArrayBuffer>);
    await w.close();

    const fetchImpl = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      expect((init?.headers as Record<string, string> | undefined)?.Range).toBe("bytes=1200-");
      expect((init?.headers as Record<string, string> | undefined)?.["If-Range"]).toBe('"e"');
      return bodyResponse(data.slice(1200), {
        status: 206,
        headers: { "Content-Range": "bytes 1200-2999/3000" },
      });
    });
    await downloadFile(deps(fetchImpl as unknown as typeof fetch), {
      itemId: "b1",
      file: { ...file(3000), etag: '"e"' },
      url: "/d",
      onBytes: () => {},
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(root.read("books/b1/f0")).toEqual(data);
  });

  it("restarts the file when the server answers 200 to a Range request", async () => {
    const root = setup();
    const data = bytes(2500, 7);
    const dir = await root.getDirectoryHandle("books", { create: true });
    const item = await dir.getDirectoryHandle("b1", { create: true });
    const part = await item.getFileHandle("f0.part", { create: true });
    const w = await part.createWritable();
    await w.write(bytes(900, 99) as Uint8Array<ArrayBuffer>); // stale bytes from another version of the file
    await w.close();
    await downloadFile(
      deps(async () => bodyResponse(data, { status: 200 })),
      {
        itemId: "b1",
        file: file(2500),
        url: "/d",
        onBytes: () => {},
      },
    );
    expect(root.read("books/b1/f0")).toEqual(data);
  });

  it("retries network errors with backoff, then gives up with an error", async () => {
    setup();
    const sleep = vi.fn(async () => {});
    const d = { ...deps(async () => Promise.reject(new TypeError("offline"))), sleep };
    await expect(
      downloadFile(d, { itemId: "b1", file: file(10), url: "/d", onBytes: () => {} }),
    ).rejects.toMatchObject({ kind: "network", message: "Download failed, tap to retry" });
    expect((sleep.mock.calls as unknown as number[][]).map((c) => c[0])).toEqual([
      1000, 2000, 4000, 8000,
    ]);
  });

  it("a QuotaExceededError while writing becomes a 'Not enough space' error", async () => {
    setup({ left: 1000 });
    await expect(
      downloadFile(
        deps(async () => bodyResponse(bytes(3000), { status: 200 })),
        {
          itemId: "b1",
          file: file(3000),
          url: "/d",
          onBytes: () => {},
        },
      ),
    ).rejects.toMatchObject({ kind: "quota", message: "Not enough space" });
  });

  it("maps 401, 403 and 404 to distinct permanent errors", async () => {
    setup();
    for (const [status, kind] of [
      [401, "auth"],
      [403, "forbidden"],
      [404, "gone"],
    ] as const) {
      await expect(
        downloadFile(
          deps(async () => new Response(null, { status })),
          {
            itemId: "b1",
            file: file(10),
            url: "/d",
            onBytes: () => {},
          },
        ),
      ).rejects.toBeInstanceOf(DownloadError);
      await expect(
        downloadFile(
          deps(async () => new Response(null, { status })),
          {
            itemId: "b1",
            file: file(10),
            url: "/d",
            onBytes: () => {},
          },
        ),
      ).rejects.toMatchObject({ kind });
    }
  });

  it("a short body is resumed on the next attempt", async () => {
    const root = setup();
    const data = bytes(3000);
    let call = 0;
    const fetchImpl = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      call++;
      if (call === 1) return bodyResponse(data.slice(0, 1000), { status: 200 });
      expect((init?.headers as Record<string, string> | undefined)?.Range).toBe("bytes=1000-");
      return bodyResponse(data.slice(1000), {
        status: 206,
        headers: { "Content-Range": "bytes 1000-2999/3000" },
      });
    });
    await downloadFile(deps(fetchImpl as unknown as typeof fetch), {
      itemId: "b1",
      file: file(3000),
      url: "/d",
      onBytes: () => {},
    });
    expect(root.read("books/b1/f0")).toEqual(data);
  });
});
