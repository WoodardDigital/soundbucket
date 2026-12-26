import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearPagedCache, Paged } from "./paged.svelte";
import { pickSort, readMusicView, writeMusicView } from "./view-state";

const flush = () => new Promise((r) => setTimeout(r, 0));

/** 120 numbered rows served 50 at a time. */
function serve(rows = 120, version = "a") {
  return vi.fn(async (offset: number) => ({
    items: Array.from({ length: Math.max(0, Math.min(50, rows - offset)) }, (_, i) => ({
      id: offset + i,
      v: version,
    })),
    total: rows,
  }));
}
type Row = { id: number; v: string };

beforeEach(() => clearPagedCache());

describe("Paged without a cache key", () => {
  it("starts empty on every reset", async () => {
    const f = serve();
    const p = new Paged<Row>(f, "rows");
    p.reset();
    await flush();
    expect(p.items).toHaveLength(50);
    p.reset();
    expect(p.items).toHaveLength(0);
  });
});

describe("Paged with a cache key", () => {
  it("renders the cached rows synchronously on return, then refreshes them", async () => {
    const first = new Paged<Row>(serve(120, "a"), "rows", () => "k");
    first.reset();
    await flush();
    first.more();
    await flush();
    expect(first.items).toHaveLength(100);

    // The user leaves and returns: a new list over the same key.
    const f = serve(120, "b");
    const back = new Paged<Row>(f, "rows", () => "k");
    back.reset();
    expect(back.items).toHaveLength(100); // no await: it is there at once
    expect(back.items[0]?.v).toBe("a");
    expect(back.loading).toBe(false); // quiet: no spinner
    await flush();
    // only the first page is fetched again; the rest stays cached until scrolled to
    expect(f).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledWith(0, expect.anything());
    expect(back.items).toHaveLength(100);
    expect(back.items.slice(0, 50).every((r) => r.v === "b")).toBe(true);
    expect(back.items.slice(50).every((r) => r.v === "a")).toBe(true);
    // paging on continues from the end of what is shown
    back.more();
    await flush();
    expect(f).toHaveBeenLastCalledWith(100, expect.anything());
    expect(back.items).toHaveLength(120);
  });

  describe.each([
    ["ascending", (n: number) => Array.from({ length: n }, (_, i) => i + 1000)],
    ["newest first", (n: number) => Array.from({ length: n }, (_, i) => 1000 + n - i)],
  ])("after a refresh, %s", (_name, make) => {
    /** A server over a mutable id list; rows are served 50 at a time like the real API. */
    const server = (data: { ids: number[] }) =>
      vi.fn(async (offset: number) => ({
        items: data.ids.slice(offset, offset + 50).map((id) => ({ id, v: "b" })),
        total: data.ids.length,
      }));

    /** Cache two pages, change the list, come back, scroll to the end: what is on screen. */
    async function scrollAfter(change: (ids: number[]) => number[]): Promise<number[]> {
      const data = { ids: make(120) };
      const first = new Paged<Row>(server(data), "rows", () => "k");
      first.reset();
      await flush();
      first.more();
      await flush();
      expect(first.items).toHaveLength(100);
      data.ids = change(data.ids);
      const back = new Paged<Row>(server(data), "rows", () => "k");
      back.reset();
      await flush();
      for (let i = 0; i < 10 && !back.done; i++) {
        back.more();
        await flush();
      }
      expect(back.done).toBe(true);
      return back.items.map((r) => r.id);
    }

    it("keeps the full list, in order, when nothing changed", async () => {
      const ids = await scrollAfter((x) => x);
      expect(ids).toEqual(make(120));
    });

    it("loses and repeats nothing when rows arrive at the top", async () => {
      const ids = await scrollAfter((x) => [9001, 9002, 9003, ...x]);
      expect(ids).toEqual([9001, 9002, 9003, ...make(120)]);
    });

    it("loses and repeats nothing when rows are removed from the top", async () => {
      const ids = await scrollAfter((x) => x.slice(4));
      expect(ids).toEqual(make(120).slice(4));
    });

    it("loses and repeats nothing when a row goes from the middle of page one", async () => {
      const ids = await scrollAfter((x) => x.filter((_, i) => i !== 20));
      expect(ids).toEqual(make(120).filter((_, i) => i !== 20));
    });

    it("loses and repeats nothing when rows are added at the end", async () => {
      const ids = await scrollAfter((x) => [...x, 7001, 7002]);
      expect(ids).toEqual([...make(120), 7001, 7002]);
    });

    it("drops the cached tail at once when page one changed", async () => {
      const data = { ids: make(120) };
      const first = new Paged<Row>(server(data), "rows", () => "k");
      first.reset();
      await flush();
      first.more();
      await flush();
      data.ids = [9001, ...data.ids];
      const back = new Paged<Row>(server(data), "rows", () => "k");
      back.reset();
      await flush();
      expect(back.items.map((r) => r.id)).toEqual(data.ids.slice(0, 50));
    });
  });

  it("keeps the cached rows when the refresh fails, with no error", async () => {
    const first = new Paged<Row>(serve(), "rows", () => "k");
    first.reset();
    await flush();
    const back = new Paged<Row>(
      async () => {
        throw new Error("offline");
      },
      "rows",
      () => "k",
    );
    back.reset();
    await flush();
    expect(back.items).toHaveLength(50);
    expect(back.error).toBeNull();
  });

  it("does not page while a refresh runs, so rows are not duplicated", async () => {
    const first = new Paged<Row>(serve(), "rows", () => "k");
    first.reset();
    await flush();
    const f = serve();
    const back = new Paged<Row>(f, "rows", () => "k");
    back.reset();
    back.more();
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(new Set(back.items.map((r) => r.id)).size).toBe(back.items.length);
  });

  it("keeps views apart by key", async () => {
    const a = new Paged<Row>(serve(), "rows", () => "title");
    a.reset();
    await flush();
    const b = new Paged<Row>(serve(), "rows", () => "artist");
    b.reset();
    expect(b.items).toHaveLength(0);
  });

  it("an abort mid-refresh leaves paging usable", async () => {
    const first = new Paged<Row>(serve(), "rows", () => "k");
    first.reset();
    await flush();
    const back = new Paged<Row>(serve(), "rows", () => "k");
    back.reset();
    back.stop();
    back.more();
    await flush();
    expect(back.items.length).toBeGreaterThan(50);
  });
});

describe("music view state", () => {
  beforeEach(() => sessionStorage.clear());

  it("remembers the library, including All, and the sorts", () => {
    expect(readMusicView()).toEqual({});
    writeMusicView({ library: "m1" });
    writeMusicView({ songSort: "artist" });
    expect(readMusicView()).toEqual({ library: "m1", songSort: "artist" });
    writeMusicView({ library: null });
    expect(readMusicView().library).toBeNull();
  });

  it("ignores junk", () => {
    sessionStorage.setItem("sb.music.view", "{nope");
    expect(readMusicView()).toEqual({});
    sessionStorage.setItem("sb.music.view", JSON.stringify({ library: 3, songSort: 4 }));
    expect(readMusicView()).toEqual({});
  });

  it("only accepts sorts that are still offered", () => {
    expect(pickSort("artist", ["title", "artist"], "title")).toBe("artist");
    expect(pickSort("gone", ["title", "artist"], "title")).toBe("title");
    expect(pickSort(undefined, ["title", "artist"], "title")).toBe("title");
  });
});
