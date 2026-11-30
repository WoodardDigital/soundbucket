import { cleanup, render } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import Sheet from "./Sheet.svelte";

afterEach(cleanup);

const children = createRawSnippet(() => ({ render: () => "<button>Road trip</button>" }));

describe("Sheet focus", () => {
  it("never scrolls the page when focus moves in or back to the trigger", async () => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    trigger.focus();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");

    const view = render(Sheet, {
      open: true,
      title: "Add to playlist",
      onclose: () => {},
      children,
    });
    await view.rerender({ open: false });

    expect(focus.mock.calls.length).toBeGreaterThanOrEqual(2); // in, then back out
    for (const call of focus.mock.calls) expect(call[0]).toEqual({ preventScroll: true });
    focus.mockRestore();
    trigger.remove();
  });
});
