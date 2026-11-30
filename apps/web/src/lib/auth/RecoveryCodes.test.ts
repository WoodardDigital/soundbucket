import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

import { inviteCode } from "./invite";
import RecoveryCodes from "./RecoveryCodes.svelte";

describe("RecoveryCodes", () => {
  it("gates Finish behind the saved checkbox", async () => {
    const onfinish = vi.fn();
    render(RecoveryCodes, { codes: ["aaaa-bbbb", "cccc-dddd"], onfinish });
    const finish = screen.getByRole("button", { name: "Continue" });
    expect(finish).toBeDisabled();
    expect(screen.getByText("aaaa-bbbb")).toBeInTheDocument();
    await fireEvent.click(screen.getByLabelText("I saved these codes"));
    expect(finish).toBeEnabled();
    await fireEvent.click(finish);
    expect(onfinish).toHaveBeenCalledOnce();
  });
});

describe("inviteCode", () => {
  it("extracts the last path segment", () => {
    expect(inviteCode("abc123")).toBe("abc123");
    expect(inviteCode("https://x.example/invite/abc123/")).toBe("abc123");
    expect(inviteCode(" https://x.example/invite/abc123?u=1 ")).toBe("abc123");
  });
});
