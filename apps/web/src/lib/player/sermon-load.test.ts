import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../api/client";
import { sermonDetail } from "../testing/sermon-fixtures";
import { player } from "./engine.svelte";

afterEach(() => vi.restoreAllMocks());

const http = (status: number) => new ApiError({ kind: "http", status, message: "x" });

describe("player.loadById with a sermon id", () => {
  it("falls back to the sermon detail when the book route answers 404", async () => {
    vi.spyOn(api, "item").mockRejectedValue(http(404));
    const sermon = vi.spyOn(api, "sermon").mockResolvedValue(sermonDetail());
    const load = vi.spyOn(player, "load").mockResolvedValue(undefined);
    await player.loadById("s1", { autoplay: false });
    expect(sermon).toHaveBeenCalledWith("s1");
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.calls[0]?.[0]).toMatchObject({
      id: "s1",
      title: "Faith Alone",
      authors: [{ name: "Pastor Example" }],
    });
    expect(load.mock.calls[0]?.[1]).toEqual({ autoplay: false });
  });

  it("rethrows the book 404 when the id is no sermon either", async () => {
    const nf = http(404);
    vi.spyOn(api, "item").mockRejectedValue(nf);
    vi.spyOn(api, "sermon").mockRejectedValue(http(404));
    const load = vi.spyOn(player, "load").mockResolvedValue(undefined);
    await expect(player.loadById("nope")).rejects.toBe(nf);
    expect(load).not.toHaveBeenCalled();
  });

  it("never asks for a sermon when the book loads", async () => {
    vi.spyOn(api, "item").mockResolvedValue(sermonDetail() as never);
    const sermon = vi.spyOn(api, "sermon");
    vi.spyOn(player, "load").mockResolvedValue(undefined);
    await player.loadById("b1");
    expect(sermon).not.toHaveBeenCalled();
  });
});
