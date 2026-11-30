import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

import TotpBoxes from "./TotpBoxes.svelte";

const box = (n: number) => screen.getByLabelText(`Digit ${n} of 6`) as HTMLInputElement;

/** Type into whichever box is focused, as a keyboard would. */
async function type(chars: string) {
  for (const c of chars) {
    const el = document.activeElement as HTMLInputElement;
    el.value = c;
    await fireEvent.input(el);
  }
}

describe("TotpBoxes", () => {
  it("renders six labelled numeric boxes", () => {
    render(TotpBoxes, { oncomplete: vi.fn() });
    for (let i = 1; i <= 6; i++) expect(box(i)).toHaveAttribute("inputmode", "numeric");
  });

  it("auto-advances and submits on the sixth digit", async () => {
    const oncomplete = vi.fn();
    render(TotpBoxes, { oncomplete });
    await type("12345");
    expect(oncomplete).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(box(6));
    await type("6");
    expect(oncomplete).toHaveBeenCalledWith("123456");
  });

  it("accepts a pasted 6-digit code", async () => {
    const oncomplete = vi.fn();
    render(TotpBoxes, { oncomplete });
    await fireEvent.paste(box(1), { clipboardData: { getData: () => "654 321" } });
    expect(oncomplete).toHaveBeenCalledWith("654321");
    expect(box(4).value).toBe("3");
  });

  it("backspace on an empty box moves back and clears the previous digit", async () => {
    render(TotpBoxes, { oncomplete: vi.fn() });
    await type("12");
    expect(document.activeElement).toBe(box(3));
    await fireEvent.keyDown(box(3), { key: "Backspace" });
    expect(document.activeElement).toBe(box(2));
    expect(box(2).value).toBe("");
    expect(box(1).value).toBe("1");
  });

  it("ignores non-digits", async () => {
    render(TotpBoxes, { oncomplete: vi.fn() });
    await type("a");
    expect(box(1).value).toBe("");
  });
});
