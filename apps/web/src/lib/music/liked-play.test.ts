import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  listLikes: vi.fn(),
  playContext: vi.fn((..._a: unknown[]) => Promise.resolve()),
  toast: vi.fn(),
}));

vi.mock("../api/client", () => ({ api: { listLikes: h.listLikes, album: vi.fn() } }));
vi.mock("../player/music-engine.svelte", () => ({ musicPlayer: { playContext: h.playContext } }));
vi.mock("../ui/toast.svelte", () => ({ toast: { show: h.toast } }));

import { playLiked } from "./play";

const tracks = (from: number, n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `t${from + i}` }));

beforeEach(() => {
  vi.clearAllMocks();
  h.listLikes.mockReset();
});

describe("playLiked", () => {
  it("queues the liked songs as a real (non-virtual) liked context so history reports it", async () => {
    h.listLikes
      .mockResolvedValueOnce({ tracks: tracks(0, 200), total: 230 })
      .mockResolvedValueOnce({ tracks: tracks(200, 30), total: 230 });
    await playLiked({ shuffle: true, sort: "title", order: "asc" });
    expect(h.listLikes.mock.calls[1]).toEqual([
      { limit: 200, offset: 200, sort: "title", order: "asc" },
    ]);
    const [ctx, start, opts] = h.playContext.mock.calls[0] as unknown as [
      { type: string; id: string; name: string; virtual?: boolean; tracks: unknown[] },
      string | null,
      { shuffle?: boolean },
    ];
    expect(ctx).toMatchObject({ type: "liked", id: "liked", name: "Liked Songs" });
    expect(ctx.virtual).toBeUndefined();
    expect(ctx.tracks).toHaveLength(230);
    expect(start).toBeNull();
    expect(opts).toEqual({ shuffle: true });
  });

  it("plays exactly the tracks it is given, from a start track, without asking the server", async () => {
    await playLiked({ tracks: tracks(0, 3) as never, startId: "t2" });
    expect(h.listLikes).not.toHaveBeenCalled();
    expect(h.playContext.mock.calls[0]?.[1]).toBe("t2");
    expect(h.playContext.mock.calls[0]?.[2]).toEqual({});
  });

  it("stops at 1000 songs", async () => {
    h.listLikes.mockImplementation((q: { limit: number; offset: number }) =>
      Promise.resolve({ tracks: tracks(q.offset, q.limit), total: 5000 }),
    );
    await playLiked({});
    const ctx = h.playContext.mock.calls[0]?.[0] as unknown as { tracks: unknown[] };
    expect(ctx.tracks).toHaveLength(1000);
  });

  it("says so when nothing is liked and when the call fails", async () => {
    h.listLikes.mockResolvedValueOnce({ tracks: [], total: 0 });
    await playLiked({});
    expect(h.playContext).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith("No liked songs yet.");
    h.listLikes.mockRejectedValueOnce(new Error("down"));
    await playLiked({});
    expect(h.toast).toHaveBeenLastCalledWith("Can't play. Check your connection.");
  });
});
