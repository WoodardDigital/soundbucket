import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  endWatch: vi.fn(),
  video: null as null | HTMLVideoElement,
}));

vi.mock("$lib/player/engine.svelte", () => ({
  player: {
    target: { title: "Video one" },
    videoElement: () => h.video,
    endWatch: (...a: unknown[]) => h.endWatch(...a),
  },
}));

import VideoOverlay from "./VideoOverlay.svelte";

beforeEach(() => {
  vi.clearAllMocks();
  h.video = document.createElement("video");
  Object.defineProperty(h.video, "requestPictureInPicture", {
    configurable: true,
    value: vi.fn(async () => ({})),
  });
  (
    HTMLElement.prototype as unknown as { requestFullscreen: () => Promise<void> }
  ).requestFullscreen = vi.fn(async () => {});
});
afterEach(() => {
  cleanup();
  delete (HTMLElement.prototype as unknown as { requestFullscreen?: unknown }).requestFullscreen;
});

describe("Watch overlay", () => {
  it("is a full-screen dialog that mounts the engine's video element", () => {
    render(VideoOverlay);
    const dlg = screen.getByRole("dialog", { name: "Video" });
    expect(dlg).toHaveAttribute("aria-modal", "true");
    expect(dlg.querySelector("video")).toBe(h.video);
    expect(screen.getByText("Video one")).toBeInTheDocument();
  });

  it("Close hands back to audio", async () => {
    render(VideoOverlay);
    await fireEvent.click(screen.getByRole("button", { name: "Close video" }));
    expect(h.endWatch).toHaveBeenCalledWith("close");
  });

  it("Escape closes it too, Back (popstate) returns to audio", async () => {
    render(VideoOverlay);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(h.endWatch).toHaveBeenCalledWith("close");
    h.endWatch.mockClear();
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(h.endWatch).toHaveBeenCalledWith("back");
  });

  it("offers Picture-in-picture and Fullscreen when supported", async () => {
    render(VideoOverlay);
    await fireEvent.click(await screen.findByRole("button", { name: "Picture-in-picture" }));
    expect(h.video?.requestPictureInPicture).toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
    expect(HTMLElement.prototype.requestFullscreen).toHaveBeenCalled();
  });

  it("hides PiP and Fullscreen when the browser has neither", () => {
    Object.defineProperty(h.video, "requestPictureInPicture", {
      configurable: true,
      value: undefined,
    });
    delete (HTMLElement.prototype as unknown as { requestFullscreen?: unknown }).requestFullscreen;
    render(VideoOverlay);
    expect(screen.queryByRole("button", { name: "Picture-in-picture" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Fullscreen" })).toBeNull();
    expect(screen.getByRole("button", { name: "Close video" })).toBeInTheDocument();
  });

  it("releases the video element on unmount", () => {
    const { unmount } = render(VideoOverlay);
    unmount();
    expect(h.video?.parentElement).toBeNull();
  });
});
