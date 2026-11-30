import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import PlaylistTile from "./PlaylistTile.svelte";

afterEach(cleanup);

describe("PlaylistTile", () => {
  it("draws the chosen album's art when it has both ids", () => {
    const { container } = render(PlaylistTile, {
      props: { name: "Road trip", coverAlbumId: "al1", coverHash: "h1" },
    });
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).toContain("/api/items/al1/cover");
  });

  it("falls back to the coloured name tile without a hash or an album", () => {
    for (const props of [
      { name: "Road trip" },
      { name: "Road trip", coverAlbumId: "al1", coverHash: null },
      { name: "Road trip", coverAlbumId: null, coverHash: "h1" },
    ]) {
      const { container } = render(PlaylistTile, { props });
      expect(container.querySelector("img")).toBeNull();
      expect(screen.getAllByText("Road trip").length).toBeGreaterThan(0);
      cleanup();
    }
  });

  it("keeps the heart for Liked Songs", () => {
    const { container } = render(PlaylistTile, {
      props: { name: "Liked Songs", liked: true, coverAlbumId: "al1", coverHash: "h1" },
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".heart")).not.toBeNull();
  });
});
