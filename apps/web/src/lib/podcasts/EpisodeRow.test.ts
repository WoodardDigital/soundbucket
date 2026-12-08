import { cleanup, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, describe, expect, it } from "vitest";
import { episode } from "../testing/podcast-fixtures";
import { youtubeNotReady } from "../youtube/api";
import EpisodeRow from "./EpisodeRow.svelte";

afterEach(cleanup);

describe("YouTube episode without a copy", () => {
  it("says Not downloaded yet, then the state a failed play reported", async () => {
    const ep = episode({ id: "yt-e1", preserved: false, pinned: false });
    render(EpisodeRow, { ep, variant: "show", youtube: true });
    expect(screen.getByTestId("yt-not-ready")).toHaveTextContent("Not downloaded yet");
    youtubeNotReady.set("yt-e1", "downloading");
    await tick();
    expect(screen.getByTestId("yt-not-ready")).toHaveTextContent("Downloading…");
    youtubeNotReady.set("yt-e1", "failed");
    await tick();
    expect(screen.getByTestId("yt-not-ready")).toHaveTextContent("Download failed");
  });

  it("shows nothing for a kept episode or an ordinary show", () => {
    render(EpisodeRow, {
      ep: episode({ id: "a", preserved: true }),
      variant: "show",
      youtube: true,
    });
    expect(screen.queryByTestId("yt-not-ready")).toBeNull();
    cleanup();
    render(EpisodeRow, { ep: episode({ id: "b", preserved: false }), variant: "show" });
    expect(screen.queryByTestId("yt-not-ready")).toBeNull();
  });

  it("uses the episode's preserveState when present", () => {
    const row = (preserveState: "none" | "queued" | "running" | "done" | "failed") =>
      render(EpisodeRow, {
        ep: episode({ id: `s-${preserveState}`, preserved: false, preserveState }),
        variant: "show",
        youtube: true,
      });
    row("queued");
    expect(screen.getByTestId("yt-not-ready")).toHaveTextContent("Downloading…");
    cleanup();
    row("running");
    expect(screen.getByTestId("yt-not-ready")).toHaveTextContent("Downloading…");
    cleanup();
    row("failed");
    expect(screen.getByTestId("yt-not-ready")).toHaveTextContent("Download failed");
    cleanup();
    row("none");
    expect(screen.getByTestId("yt-not-ready")).toHaveTextContent("Not downloaded yet");
    cleanup();
    row("done");
    expect(screen.queryByTestId("yt-not-ready")).toBeNull();
  });
});
