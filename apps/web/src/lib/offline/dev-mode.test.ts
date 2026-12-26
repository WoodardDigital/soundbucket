import { describe, expect, it, vi } from "vitest";
import { DevMode, WEB_CONFIG_RECHECK_MS } from "./dev-mode";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("DevMode (the service worker's SB_DEV_NO_CACHE flag)", () => {
  it("never holds a request while the flag is unknown, and asks only once for a burst", async () => {
    const answer = deferred<boolean>();
    const fetchFlag = vi.fn(() => answer.promise);
    const dev = new DevMode({ fetchFlag });
    // a cold start: the navigation and several /_app/ requests arrive before the answer
    for (let i = 0; i < 6; i++) expect(dev.networkFirst()).toBe(false);
    expect(fetchFlag).toHaveBeenCalledTimes(1);
    answer.resolve(false);
    await dev.refresh();
    expect(dev.known).toBe(false);
  });

  it("does not ask again once the flag is known to be off", async () => {
    let t = 0;
    const fetchFlag = vi.fn(async () => false);
    const dev = new DevMode({ fetchFlag, now: () => t });
    dev.networkFirst();
    await dev.refresh();
    t += WEB_CONFIG_RECHECK_MS * 10;
    for (let i = 0; i < 5; i++) expect(dev.networkFirst()).toBe(false);
    expect(fetchFlag).toHaveBeenCalledTimes(1);
  });

  it("goes network first once the flag is on, drops the shell, and re-checks at most every 30 s", async () => {
    let t = 0;
    let on = true;
    const onEnabled = vi.fn(async () => {});
    const fetchFlag = vi.fn(async () => on);
    const dev = new DevMode({ fetchFlag, onEnabled, now: () => t });
    expect(dev.networkFirst()).toBe(false);
    await dev.refresh();
    expect(onEnabled).toHaveBeenCalledTimes(1);
    expect(dev.networkFirst()).toBe(true);
    expect(fetchFlag).toHaveBeenCalledTimes(1);
    t += WEB_CONFIG_RECHECK_MS + 1;
    on = false;
    dev.networkFirst();
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchFlag).toHaveBeenCalledTimes(2);
    await dev.refresh();
    expect(dev.networkFirst()).toBe(false);
  });

  it("a failed ask counts as off", async () => {
    const dev = new DevMode({
      fetchFlag: async () => {
        throw new Error("offline");
      },
    });
    expect(await dev.refresh()).toBe(false);
    expect(dev.known).toBe(false);
  });
});
