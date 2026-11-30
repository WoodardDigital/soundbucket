import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, describe, expect, it } from "vitest";
import StatusChip, { toDriveState } from "./StatusChip.svelte";

afterEach(cleanup);

describe("StatusChip", () => {
  it.each([
    ["connected", "Connected"],
    ["needs_reconnect", "Needs reconnect"],
    ["disconnected", "Disconnected"],
  ] as const)("shows the %s state with its words, not only a colour", (state, label) => {
    const { container } = render(StatusChip, { props: { state } });
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(container.querySelector("[data-state]")).toHaveAttribute("data-state", state);
  });

  it("maps server statuses to chip states; anything unknown is disconnected", () => {
    expect(toDriveState("connected")).toBe("connected");
    expect(toDriveState("needs_reconnect")).toBe("needs_reconnect");
    expect(toDriveState("revoked")).toBe("disconnected");
    expect(toDriveState("pending")).toBe("disconnected");
    expect(toDriveState(undefined)).toBe("disconnected");
  });
});
