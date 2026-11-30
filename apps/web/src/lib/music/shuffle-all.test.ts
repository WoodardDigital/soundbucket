import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  tracks: vi.fn(),
  playContext: vi.fn(() => Promise.resolve()),
  toast: vi.fn(),
}));

vi.mock("../api/client", () => ({ api: { tracks: h.tracks, album: vi.fn() } }));
vi.mock("../player/music-engine.svelte", () => ({ musicPlayer: { playContext: h.playContext } }));
vi.mock("../ui/toast.svelte", () => ({ toast: { show: h.toast } }));

import { shuffleAll } from "./play";

function tracks(from: number, n: number) {
  return Array.from({ length: n }, (_, i) => ({ id: `t${from + i}` }));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.tracks.mockReset();
});

describe("shuffleAll", () => {
  it("queues every song as a virtual playlist with shuffle on", async () => {
    h.tracks
      .mockResolvedValueOnce({ tracks: tracks(0, 200), total: 250 })
      .mockResolvedValueOnce({ tracks: tracks(200, 50), total: 250 });
    await shuffleAll(null);
    expect(h.tracks).toHaveBeenCalledTimes(2);
    expect(h.tracks.mock.calls[1]?.[0]).toMatchObject({ offset: 200, limit: 200 });
    const [ctx, start, opts] = h.playContext.mock.calls[0] as unknown as [
      { type: string; id: string; virtual: boolean; tracks: unknown[] },
      null,
      { shuffle: boolean },
    ];
    expect(ctx).toMatchObject({ type: "playlist", id: "shuffle-all", virtual: true });
    expect(ctx.tracks).toHaveLength(250);
    expect(start).toBeNull();
    expect(opts).toEqual({ shuffle: true });
  });

  it("limits to the chosen library", async () => {
    h.tracks.mockResolvedValueOnce({ tracks: tracks(0, 3), total: 3 });
    await shuffleAll("m2");
    expect(h.tracks.mock.calls[0]?.[0]).toMatchObject({ library: "m2" });
  });

  it("says so when there is nothing to shuffle", async () => {
    h.tracks.mockResolvedValueOnce({ tracks: [], total: 0 });
    await shuffleAll(null);
    expect(h.playContext).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledWith("No songs to shuffle yet.");
  });

  it("stops at 1000 songs however large the library claims to be", async () => {
    h.tracks.mockImplementation((q: { limit: number; offset: number }) =>
      Promise.resolve({ tracks: tracks(q.offset, q.limit), total: 1_000_000 }),
    );
    await shuffleAll(null);
    expect(h.tracks).toHaveBeenCalledTimes(5);
    const call = h.playContext.mock.calls[0] as unknown as [{ tracks: unknown[] }];
    const ctx = call[0];
    expect(ctx.tracks).toHaveLength(1000);
  });

  it("stops on a short page even when the total says there is more", async () => {
    h.tracks.mockResolvedValue({ tracks: tracks(0, 5), total: 900 });
    await shuffleAll(null);
    expect(h.tracks).toHaveBeenCalledTimes(1);
    expect(h.playContext).toHaveBeenCalledTimes(1);
  });

  it("ignores a second tap while the first is still loading", async () => {
    let release: (v: unknown) => void = () => {};
    h.tracks.mockReturnValueOnce(new Promise((r) => (release = r)));
    const first = shuffleAll(null);
    await shuffleAll(null);
    expect(h.tracks).toHaveBeenCalledTimes(1);
    release({ tracks: tracks(0, 2), total: 2 });
    await first;
    expect(h.playContext).toHaveBeenCalledTimes(1);
  });

  it("reports a failure instead of throwing", async () => {
    h.tracks.mockRejectedValueOnce(new Error("offline"));
    await expect(shuffleAll(null)).resolves.toBeUndefined();
    expect(h.toast).toHaveBeenCalledWith("Couldn't start shuffle.");
  });
});
