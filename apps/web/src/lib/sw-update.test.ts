import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = () => void;

function setup(devNoCache: boolean | "fail") {
  const waiting = { postMessage: vi.fn() };
  const swListeners: Record<string, Listener> = {};
  vi.stubGlobal("navigator", {
    serviceWorker: {
      controller: {},
      getRegistration: async () => ({ waiting, addEventListener: () => {} }),
      addEventListener: (type: string, fn: Listener) => {
        swListeners[type] = fn;
      },
    },
  });
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (devNoCache === "fail") throw new Error("offline");
      return { ok: true, json: async () => ({ devNoCache }) };
    }),
  );
  return { waiting, swListeners, reload };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("swUpdate", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllGlobals());

  it("auto-applies a waiting worker and reloads on takeover in dev no-cache mode", async () => {
    const { waiting, swListeners, reload } = setup(true);
    const { swUpdate } = await import("./sw-update.svelte");
    swUpdate.watch();
    await flush();
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    expect(swUpdate.waiting).toBeNull();
    swListeners.controllerchange?.();
    await flush();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("keeps the prompt flow when dev mode is off", async () => {
    const { waiting, swListeners, reload } = setup(false);
    const { swUpdate } = await import("./sw-update.svelte");
    swUpdate.watch();
    await flush();
    expect(waiting.postMessage).not.toHaveBeenCalled();
    expect(swUpdate.waiting).not.toBeNull();
    swListeners.controllerchange?.();
    await flush();
    expect(reload).not.toHaveBeenCalled();
    swUpdate.apply();
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    swListeners.controllerchange?.();
    await flush();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("treats a failed /api/web-config as off", async () => {
    const { waiting } = setup("fail");
    const { swUpdate } = await import("./sw-update.svelte");
    swUpdate.watch();
    await flush();
    expect(waiting.postMessage).not.toHaveBeenCalled();
    expect(swUpdate.waiting).not.toBeNull();
  });
});
