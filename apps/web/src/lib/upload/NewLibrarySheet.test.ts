import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ createUserLibrary: vi.fn(), refreshMe: vi.fn() }));

vi.mock("$lib/api/client", async (orig) => {
  const real = await orig<typeof import("$lib/api/client")>();
  return { ...real, api: { createUserLibrary: h.createUserLibrary } };
});
vi.mock("$lib/auth/session.svelte", () => ({ session: { refreshMe: h.refreshMe } }));

import NewLibrarySheet from "./NewLibrarySheet.svelte";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function create(opts: { music?: boolean; sermons?: boolean }) {
  h.createUserLibrary.mockResolvedValue({ library: { id: "l1" } });
  const oncreated = vi.fn();
  render(NewLibrarySheet, { open: true, onclose: vi.fn(), oncreated });
  await fireEvent.input(screen.getByLabelText("Name"), { target: { value: "Messages" } });
  if (opts.music) await fireEvent.click(screen.getByRole("button", { name: "Music" }));
  if (opts.sermons) await fireEvent.click(screen.getByRole("button", { name: "Sermons" }));
  await fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(oncreated).toHaveBeenCalled());
}

describe("NewLibrarySheet sermons type", () => {
  it("offers Sermons as a library type and creates a library of kind sermon", async () => {
    await create({ sermons: true });
    expect(
      screen.getByText("Each file is its own sermon. Top folders are preachers."),
    ).toBeInTheDocument();
    expect(h.createUserLibrary).toHaveBeenCalledWith({ name: "Messages", kind: "sermon" });
  });

  it("sends kind book by default and kind music for music, never a layout", async () => {
    await create({});
    expect(h.createUserLibrary).toHaveBeenCalledWith({ name: "Messages", kind: "book" });
    cleanup();
    h.createUserLibrary.mockClear();
    await create({ music: true });
    expect(screen.queryByText(/Top folders are preachers/)).toBeNull();
    expect(h.createUserLibrary).toHaveBeenCalledWith({ name: "Messages", kind: "music" });
  });
});
