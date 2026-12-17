import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const goto = vi.fn();
vi.mock("$app/navigation", () => ({ goto: (...a: unknown[]) => goto(...a) }));

import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { toast } from "$lib/ui/toast.svelte";
import Page from "./+page.svelte";

beforeEach(() => {
  vi.restoreAllMocks();
  goto.mockReset();
  toast.items = [];
});

describe("/setup/library", () => {
  it("shows the Create your first library step for an admin with no libraries", async () => {
    session.me = { id: "u1", isAdmin: true, libraries: [] } as never;
    const lib = vi.spyOn(api, "createLibrary").mockResolvedValue({
      library: { id: "l1" },
      warnings: [],
    });
    vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
    render(Page);

    expect(await screen.findByRole("heading", { name: "Create your first library" })).toBeVisible();
    // The folder must be the real one in the bucket: it starts empty and Create waits for it.
    expect(screen.getByLabelText("Bucket prefix")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Create library" })).toBeDisabled();
    await fireEvent.input(screen.getByLabelText("Bucket prefix"), {
      target: { value: "Audiobooks/" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Create library" }));
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/"));
    expect(lib).toHaveBeenCalledWith({ name: "Audiobooks", kind: "book", prefix: "Audiobooks/" });
    expect(toast.items[0]?.text).toMatch(/first scan has started/);
  });

  it("enables the Podcasts type with the podcasts/ default prefix and the streaming helper text", async () => {
    session.me = { id: "u1", isAdmin: true, libraries: [] } as never;
    const lib = vi.spyOn(api, "createLibrary").mockResolvedValue({
      library: { id: "l3" },
      warnings: [],
    });
    vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
    render(Page);

    const pod = await screen.findByRole("radio", { name: /Podcasts/ });
    expect(pod).toBeEnabled();
    await fireEvent.click(pod);
    expect(pod).toBeChecked();
    expect(screen.getByLabelText("Library name")).toHaveValue("Podcasts");
    expect(screen.getByLabelText("Bucket prefix")).toHaveValue("podcasts/");
    expect(
      screen.getByText(
        "Only needed to keep episode copies on the server. Streaming doesn't use the bucket.",
      ),
    ).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Create library" }));
    await waitFor(() =>
      expect(lib).toHaveBeenCalledWith({ name: "Podcasts", kind: "podcast", prefix: "podcasts/" }),
    );
    expect(toast.items[0]?.text).toBe("Library created.");
  });

  it("offers Sermons with its own default name and warns the type can't change", async () => {
    session.me = { id: "u1", isAdmin: true, libraries: [] } as never;
    const lib = vi.spyOn(api, "createLibrary").mockResolvedValue({
      library: { id: "l4" },
      warnings: [],
    });
    vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
    render(Page);

    expect(await screen.findByText("Type (can't be changed later)")).toBeInTheDocument();
    const sermons = await screen.findByRole("radio", { name: /Sermons/ });
    expect(sermons).toBeEnabled();
    await fireEvent.click(sermons);
    expect(sermons).toBeChecked();
    expect(screen.getByLabelText("Library name")).toHaveValue("Sermons");
    expect(screen.getByLabelText("Bucket prefix")).toHaveValue("");
    await fireEvent.input(screen.getByLabelText("Bucket prefix"), {
      target: { value: "sermons/" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Create library" }));
    await waitFor(() =>
      expect(lib).toHaveBeenCalledWith({ name: "Sermons", kind: "sermon", prefix: "sermons/" }),
    );
    expect(toast.items[0]?.text).toMatch(/first scan has started/);
  });

  it("creates a music library when the Music type is picked", async () => {
    session.me = { id: "u1", isAdmin: true, libraries: [] } as never;
    const lib = vi.spyOn(api, "createLibrary").mockResolvedValue({
      library: { id: "l2" },
      warnings: [],
    });
    vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
    render(Page);

    const music = await screen.findByRole("radio", { name: /Music/ });
    expect(music).toBeEnabled();
    await fireEvent.click(music);
    expect(music).toBeChecked();
    expect(screen.getByLabelText("Library name")).toHaveValue("Music");
    expect(screen.getByLabelText("Bucket prefix")).toHaveValue("");
    await fireEvent.input(screen.getByLabelText("Bucket prefix"), { target: { value: "music/" } });
    await fireEvent.click(screen.getByRole("button", { name: "Create library" }));
    await waitFor(() =>
      expect(lib).toHaveBeenCalledWith({ name: "Music", kind: "music", prefix: "music/" }),
    );
  });

  it("is skipped when a library already exists", async () => {
    session.me = { id: "u1", isAdmin: true, libraries: [{ id: "l1" }] } as never;
    render(Page);
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/", { replaceState: true }));
    expect(screen.queryByLabelText("Library name")).toBeNull();
  });

  it("is skipped for a non-admin", async () => {
    session.me = { id: "u2", isAdmin: false, libraries: [] } as never;
    render(Page);
    await waitFor(() => expect(goto).toHaveBeenCalledWith("/", { replaceState: true }));
  });
});
