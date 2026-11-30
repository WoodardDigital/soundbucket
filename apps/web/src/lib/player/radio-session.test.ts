import type { RadioRequest, RadioResponse, TrackSummary } from "@soundbucket/api";
import { describe, expect, it, vi } from "vitest";
import { track } from "../testing/music-fixtures";
import { RADIO_EXCLUDE_MAX, RADIO_LOW_WATER, RadioSession } from "./radio-session";

const tr = (...ids: string[]): TrackSummary[] => ids.map((id) => track({ id }));
const res = (ids: string[], session = "s1"): RadioResponse => ({
  tracks: tr(...ids),
  session,
  seedTitle: "Seed",
});

function fake(...batches: RadioResponse[]) {
  const calls: RadioRequest[] = [];
  const queue = [...batches];
  const radio = vi.fn(async (body: RadioRequest) => {
    calls.push(body);
    return queue.shift() ?? res([], "end");
  });
  return { api: { radio }, radio, calls };
}

describe("RadioSession", () => {
  it("start sends the seed with limit 25 and keeps the session", async () => {
    const f = fake(res(["a", "b"], "s1"));
    const r = new RadioSession(f.api);
    const out = await r.start({ type: "track", id: "x" });
    expect(f.calls[0]).toEqual({ seed: { type: "track", id: "x" }, limit: 25 });
    expect(out.tracks).toHaveLength(2);
    expect(r.session).toBe("s1");
    expect(r.active).toBe(true);
    expect(r.exclude).toEqual(["a", "b"]);
  });

  it("asks for the next batch only when 3 or fewer are left", async () => {
    const r = new RadioSession(fake(res(["a"])).api);
    expect(r.needsMore(0)).toBe(false); // not started
    await r.start({ type: "liked" });
    expect(r.needsMore(RADIO_LOW_WATER + 1)).toBe(false);
    expect(r.needsMore(RADIO_LOW_WATER)).toBe(true);
    expect(r.needsMore(0)).toBe(true);
  });

  it("the next batch excludes everything played or queued and passes the session back", async () => {
    const f = fake(res(["a", "b"], "s1"), res(["c", "d"], "s2"), res(["e"], "s3"));
    const r = new RadioSession(f.api);
    await r.start({ type: "artist", id: "ar" });
    const more = await r.nextBatch();
    expect(more.map((t) => t.id)).toEqual(["c", "d"]);
    expect(f.calls[1]).toEqual({
      seed: { type: "artist", id: "ar" },
      limit: 25,
      exclude: ["a", "b"],
      session: "s1",
    });
    await r.nextBatch();
    expect(f.calls[2]?.exclude).toEqual(["a", "b", "c", "d"]);
    expect(f.calls[2]?.session).toBe("s2");
    expect(r.session).toBe("s3");
  });

  it("start can seed exclude with the finished context (autoplay)", async () => {
    const f = fake(res(["n1"]), res(["n2"]));
    const r = new RadioSession(f.api);
    await r.start({ type: "tracks", ids: ["t1"] }, { exclude: ["t1", "t2"] });
    expect(f.calls[0]?.exclude).toEqual(["t1", "t2"]);
    await r.nextBatch();
    expect(f.calls[1]?.exclude).toEqual(["t1", "t2", "n1"]);
  });

  it("never runs two fetches at once", async () => {
    let release: (v: RadioResponse) => void = () => {};
    const radio = vi
      .fn()
      .mockResolvedValueOnce(res(["a"]))
      .mockImplementationOnce(() => new Promise<RadioResponse>((r) => (release = r)));
    const r = new RadioSession({ radio });
    await r.start({ type: "liked" });
    const first = r.nextBatch();
    expect(r.needsMore(0)).toBe(false); // busy
    expect(await r.nextBatch()).toEqual([]);
    expect(radio).toHaveBeenCalledTimes(2);
    release(res(["b"]));
    expect((await first).map((t) => t.id)).toEqual(["b"]);
    expect(r.needsMore(0)).toBe(true);
  });

  it("an empty batch (or only repeats) ends the radio: nothing more is fetched", async () => {
    const f = fake(res(["a"]), res([]));
    const r = new RadioSession(f.api);
    await r.start({ type: "liked" });
    expect(await r.nextBatch()).toEqual([]);
    expect(r.active).toBe(false);
    expect(r.needsMore(0)).toBe(false);
    expect(await r.nextBatch()).toEqual([]);
    expect(f.radio).toHaveBeenCalledTimes(2);
  });

  it("a batch of only already-seen tracks counts as empty", async () => {
    const f = fake(res(["a"]), res(["a"]));
    const r = new RadioSession(f.api);
    await r.start({ type: "liked" });
    expect(await r.nextBatch()).toEqual([]);
    expect(r.active).toBe(false);
  });

  it("a failed fetch returns nothing and may be retried", async () => {
    const radio = vi
      .fn()
      .mockResolvedValueOnce(res(["a"]))
      .mockRejectedValueOnce(new Error("net"))
      .mockResolvedValueOnce(res(["b"]));
    const r = new RadioSession({ radio });
    await r.start({ type: "liked" });
    expect(await r.nextBatch()).toEqual([]);
    expect(r.active).toBe(true);
    expect((await r.nextBatch()).map((t) => t.id)).toEqual(["b"]);
  });

  it("exclude keeps the most recent 1000 ids", async () => {
    const many = Array.from({ length: 1200 }, (_, i) => `t${i}`);
    const f = fake(res(many.slice(0, 25)));
    const r = new RadioSession(f.api);
    await r.start({ type: "liked" }, { exclude: many });
    expect(f.calls[0]?.exclude).toHaveLength(RADIO_EXCLUDE_MAX);
    expect(f.calls[0]?.exclude?.at(-1)).toBe("t1199");
    expect(r.exclude).toHaveLength(RADIO_EXCLUDE_MAX);
  });

  it("clear drops a batch that lands afterwards", async () => {
    let release: (v: RadioResponse) => void = () => {};
    const radio = vi
      .fn()
      .mockResolvedValueOnce(res(["a"]))
      .mockImplementationOnce(() => new Promise<RadioResponse>((r) => (release = r)));
    const r = new RadioSession({ radio });
    await r.start({ type: "liked" });
    const pending = r.nextBatch();
    r.clear();
    release(res(["late"]));
    expect(await pending).toEqual([]);
    expect(r.active).toBe(false);
    expect(r.session).toBeNull();
  });
});
