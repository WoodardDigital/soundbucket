import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  genre: vi.fn(),
  playContext: vi.fn((..._a: unknown[]) => Promise.resolve()),
  toast: vi.fn(),
}));

vi.mock("../api/client", () => ({ api: { genre: h.genre, album: vi.fn() } }));
vi.mock("../player/music-engine.svelte", () => ({ musicPlayer: { playContext: h.playContext } }));
vi.mock("../ui/toast.svelte", () => ({ toast: { show: h.toast } }));

import { playGenre } from "./play";

const tracks = (from: number, n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `t${from + i}` }));

beforeEach(() => {
  vi.clearAllMocks();
  h.genre.mockReset();
});

describe("playGenre", () => {
  it("queues the genre's songs as a virtual playlist, honouring shuffle", async () => {
    h.genre
      .mockResolvedValueOnce({ tracks: tracks(0, 200), total: 250 })
      .mockResolvedValueOnce({ tracks: tracks(200, 50), total: 250 });
    await playGenre("g1", "Rock", { shuffle: true });
    expect(h.genre.mock.calls[1]).toEqual(["g1", { limit: 200, offset: 200 }]);
    const [ctx, start, opts] = h.playContext.mock.calls[0] as unknown as [
      { type: string; id: string; name: string; virtual: boolean; tracks: unknown[] },
      null,
      { shuffle: boolean },
    ];
    expect(ctx).toMatchObject({ type: "playlist", id: "genre-g1", name: "Rock", virtual: true });
    expect(ctx.tracks).toHaveLength(250);
    expect(start).toBeNull();
    expect(opts).toEqual({ shuffle: true });
    h.genre.mockResolvedValueOnce({ tracks: tracks(0, 2), total: 2 });
    await playGenre("g1", "Rock", { shuffle: false });
    expect(h.playContext.mock.calls[1]?.[2]).toEqual({ shuffle: false });
  });

  it("stops at 500 songs, the same cap as the track-ids call", async () => {
    h.genre.mockImplementation((_id: string, q: { limit: number; offset: number }) =>
      Promise.resolve({ tracks: tracks(q.offset, q.limit), total: 5000 }),
    );
    await playGenre("g1", "Rock", { shuffle: false });
    const ctx = h.playContext.mock.calls[0]?.[0] as unknown as { tracks: unknown[] };
    expect(ctx.tracks).toHaveLength(500);
    expect(h.genre).toHaveBeenCalledTimes(3);
  });

  it("says so for an empty genre and on a failure", async () => {
    h.genre.mockResolvedValueOnce({ tracks: [], total: 0 });
    await playGenre("g1", "Rock", { shuffle: false });
    expect(h.playContext).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith("No songs in this genre.");
    h.genre.mockRejectedValueOnce(new Error("down"));
    await playGenre("g1", "Rock", { shuffle: false });
    expect(h.toast).toHaveBeenLastCalledWith("Couldn't start that genre.");
  });
});
