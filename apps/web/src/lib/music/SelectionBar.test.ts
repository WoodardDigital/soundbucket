import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "../ui/toast.svelte";
import SelectionBar from "./SelectionBar.svelte";
import { Selection } from "./selection.svelte";

afterEach(() => {
  cleanup();
  toast.items = [];
});

const ids = ["a", "b", "c"];

describe("SelectionBar", () => {
  it("shows nothing until selection mode is on", () => {
    render(SelectionBar, { props: { sel: new Selection(), noun: "song", ids, onadd: vi.fn() } });
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("counts picks, selects all, and adds the picked songs", async () => {
    const sel = new Selection();
    sel.enter("a");
    const onadd = vi.fn();
    const onplay = vi.fn();
    render(SelectionBar, { props: { sel, noun: "song", ids, onadd, onplay } });
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(await screen.findByText("3 selected")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Select all" })).toBeDisabled();
    await fireEvent.click(screen.getByRole("button", { name: "Add 3 to playlist" }));
    expect(onadd).toHaveBeenCalledOnce();
    await fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(onplay).toHaveBeenCalledOnce();
  });

  it("names albums in the add button and has no Play without a handler", () => {
    const sel = new Selection();
    sel.selectAll(["a", "b"]);
    render(SelectionBar, { props: { sel, noun: "album", ids, onadd: vi.fn() } });
    expect(screen.getByRole("button", { name: "Add 2 albums to playlist" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Play" })).toBeNull();
  });

  it("asks for a pick first and disables Add when offline", () => {
    const sel = new Selection();
    sel.enter();
    const { unmount } = render(SelectionBar, {
      props: { sel, noun: "song", ids, onadd: vi.fn() },
    });
    expect(screen.getByText("Select songs")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add 0 to playlist" })).toBeDisabled();
    unmount();
    sel.selectAll(ids);
    render(SelectionBar, { props: { sel, noun: "song", ids, onadd: vi.fn(), disabled: true } });
    expect(screen.getByRole("button", { name: "Add 3 to playlist" })).toBeDisabled();
  });

  it("Clear and Escape both leave selection mode", async () => {
    const sel = new Selection();
    sel.selectAll(ids);
    render(SelectionBar, { props: { sel, noun: "song", ids, onadd: vi.fn() } });
    await fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(sel.active).toBe(false);
    expect(sel.count).toBe(0);

    sel.selectAll(ids);
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(sel.active).toBe(false);
  });

  it("tells you when the cap kept Select all from taking everything", async () => {
    const sel = new Selection(2);
    sel.enter();
    render(SelectionBar, { props: { sel, noun: "song", ids, onadd: vi.fn() } });
    await fireEvent.click(screen.getByRole("button", { name: "Select all" }));
    expect(sel.count).toBe(2);
    expect(toast.items[0]?.text).toBe("2 songs is the most at once");
  });
});
