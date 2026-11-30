import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BeforeInstallPromptEvent, installPrompt } from "./install.svelte";

function fakePrompt(outcome: "accepted" | "dismissed" = "accepted") {
  const ev = new Event("beforeinstallprompt", { cancelable: true }) as BeforeInstallPromptEvent;
  ev.prompt = vi.fn(async () => {});
  ev.userChoice = Promise.resolve({ outcome, platform: "web" });
  return ev;
}

let stop: () => void;
beforeEach(() => {
  stop = installPrompt.start(window);
});
afterEach(() => {
  stop();
  installPrompt.deferred = null;
});

describe("installPrompt store", () => {
  it("keeps the browser's install event and stops the mini-infobar", () => {
    const ev = fakePrompt();
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(installPrompt.deferred).toBe(ev);
  });

  it("clears the saved prompt once the app is installed", () => {
    window.dispatchEvent(fakePrompt());
    window.dispatchEvent(new Event("appinstalled"));
    expect(installPrompt.deferred).toBeNull();
  });

  it("calls prompt() on the saved event and reports the choice", async () => {
    const ev = fakePrompt("dismissed");
    window.dispatchEvent(ev);
    await expect(installPrompt.install()).resolves.toBe("dismissed");
    expect(ev.prompt).toHaveBeenCalledTimes(1);
    // A saved prompt can only be shown once.
    expect(installPrompt.deferred).toBeNull();
    await expect(installPrompt.install()).resolves.toBe("unavailable");
  });

  it("does nothing when no prompt was offered", async () => {
    await expect(installPrompt.install()).resolves.toBe("unavailable");
  });

  it("stops listening after the cleanup runs", () => {
    stop();
    const ev = fakePrompt();
    window.dispatchEvent(ev);
    expect(installPrompt.deferred).toBeNull();
    expect(ev.defaultPrevented).toBe(false);
    stop = () => {};
  });
});
