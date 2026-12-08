import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ goto: vi.fn(), resolve: vi.fn(), create: vi.fn() }));
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => h.goto(...a) }));
vi.mock("./api", async (orig) => ({
  ...(await orig<typeof import("./api")>()),
  youtubeApi: { resolve: h.resolve, createPodcast: h.create },
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import AddYouTubeSheet from "./AddYouTubeSheet.svelte";

const resolved = {
  kind: "channel",
  id: "UC_EXAMPLE1",
  displayName: "Example Channel",
  cover: null,
  handle: "@example",
  alreadyAdded: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  session.me = {
    id: "u",
    username: "ben",
    displayName: "Ben",
    isAdmin: false,
    totpEnabled: false,
    libraries: [{ id: "l1", name: "Pods", kind: "podcast", role: "listener", canDownload: true }],
    preferences: {},
  } as never;
  h.resolve.mockResolvedValue(resolved);
  h.create.mockResolvedValue({ id: "p9", title: "Example Channel" });
});
afterEach(cleanup);

async function lookUp(text = "https://www.youtube.com/@example") {
  await fireEvent.input(screen.getByLabelText("Channel or playlist link"), {
    target: { value: text },
  });
  await fireEvent.click(screen.getByRole("button", { name: "Look up" }));
}

describe("Add YouTube channel or playlist", () => {
  it("cannot add before the link is looked up", () => {
    render(AddYouTubeSheet, { open: true, onclose: vi.fn() });
    expect(screen.getByRole("button", { name: "Add to podcasts" })).toBeDisabled();
  });

  it("shows what was found, with Skip Shorts on by default", async () => {
    render(AddYouTubeSheet, { open: true, onclose: vi.fn() });
    await lookUp();
    expect(await screen.findByText("Example Channel")).toBeInTheDocument();
    expect(h.resolve).toHaveBeenCalledWith("https://www.youtube.com/@example", "l1");
    expect(screen.getByLabelText(/Skip Shorts/)).toBeChecked();
    expect(screen.getByLabelText(/Audio only/)).toBeChecked();
  });

  it("says Already added and does not offer the form", async () => {
    h.resolve.mockResolvedValue({ ...resolved, alreadyAdded: true });
    render(AddYouTubeSheet, { open: true, onclose: vi.fn() });
    await lookUp();
    expect(await screen.findByText("Already added")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Skip Shorts/)).toBeNull();
    expect(screen.getByRole("button", { name: "Add to podcasts" })).toBeDisabled();
  });

  it("links to the existing show when resolve returns its podcastId", async () => {
    h.resolve.mockResolvedValue({ ...resolved, alreadyAdded: true, podcastId: "p9" });
    render(AddYouTubeSheet, { open: true, onclose: vi.fn() });
    await lookUp();
    expect(await screen.findByRole("link", { name: "Open it" })).toHaveAttribute(
      "href",
      "/podcasts/p9",
    );
  });

  it("adds the source with its options and opens the show", async () => {
    const onclose = vi.fn();
    const onadded = vi.fn();
    render(AddYouTubeSheet, { open: true, onclose, onadded });
    await lookUp();
    await screen.findByText("Example Channel");
    await fireEvent.click(screen.getByLabelText(/Skip Shorts/));
    await fireEvent.input(screen.getByLabelText("Longest episode (minutes)"), {
      target: { value: "90" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Add to podcasts" }));
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.create).toHaveBeenCalledWith({
      libraryId: "l1",
      source: {
        type: "youtube",
        kind: "channel",
        id: "UC_EXAMPLE1",
        options: { audioOnly: true, maxMinutes: 90, skipShorts: false, backfill: 10 },
      },
      storageMode: "preserve",
      retention: { kind: "all", value: null },
    });
    expect(onadded).toHaveBeenCalledWith("p9");
    expect(onclose).toHaveBeenCalled();
    expect(h.goto).toHaveBeenCalledWith("/podcasts/p9");
  });

  it("explains a refused link", async () => {
    h.resolve.mockRejectedValue(
      new ApiError({ kind: "http", status: 400, code: "youtube_video_not_supported" }),
    );
    render(AddYouTubeSheet, { open: true, onclose: vi.fn() });
    await lookUp("https://www.youtube.com/watch?v=abc");
    expect(await screen.findByRole("alert")).toHaveTextContent(/single video/);
    expect(screen.getByRole("button", { name: "Add to podcasts" })).toBeDisabled();
  });

  it("links to the show that is already there", async () => {
    const err = new ApiError({ kind: "http", status: 409, code: "already_subscribed" });
    err.podcastId = "p3";
    h.create.mockRejectedValue(err);
    render(AddYouTubeSheet, { open: true, onclose: vi.fn() });
    await lookUp();
    await screen.findByText("Example Channel");
    await fireEvent.click(screen.getByRole("button", { name: "Add to podcasts" }));
    expect(await screen.findByRole("link", { name: "Open it" })).toHaveAttribute(
      "href",
      "/podcasts/p3",
    );
  });

  it("says when YouTube is turned off", async () => {
    h.create.mockRejectedValue(
      new ApiError({ kind: "http", status: 409, code: "youtube_disabled" }),
    );
    render(AddYouTubeSheet, { open: true, onclose: vi.fn() });
    await lookUp();
    await screen.findByText("Example Channel");
    await fireEvent.click(screen.getByRole("button", { name: "Add to podcasts" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/isn't turned on/);
  });

  it("will not add with a Past videos number over the limit", async () => {
    render(AddYouTubeSheet, { open: true, onclose: vi.fn() });
    await lookUp();
    await screen.findByText("Example Channel");
    await fireEvent.input(screen.getByLabelText("Past videos to fetch"), {
      target: { value: "80" },
    });
    expect(screen.getByRole("button", { name: "Add to podcasts" })).toBeDisabled();
  });
});
