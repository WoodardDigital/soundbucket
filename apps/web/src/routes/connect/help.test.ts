import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Help from "./+page.svelte";

const ORIGIN = window.location.origin;
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(cleanup);

describe("Connect help page", () => {
  it("shows the endpoint URL and the three how-tos", () => {
    render(Help);
    expect(screen.getByLabelText("Connection address")).toHaveValue(`${ORIGIN}/mcp`);
    expect(screen.getByText("Claude.ai (in the browser)")).toBeInTheDocument();
    expect(screen.getByText(/Add custom connector/)).toBeInTheDocument();
    expect(screen.getByText("Claude apps (desktop and mobile)")).toBeInTheDocument();
    expect(screen.getByLabelText("Claude Code command")).toHaveValue(
      `claude mcp add --transport http soundbucket ${ORIGIN}/mcp`,
    );
  });

  it("says what it can and can't do", () => {
    render(Help);
    expect(
      screen.getByText(/only things it can delete are songs in your playlists/),
    ).toBeInTheDocument();
    expect(screen.getByText(/two-factor check/)).toBeInTheDocument();
  });

  it("copies the address and confirms", async () => {
    render(Help);
    const buttons = screen.getAllByRole("button", { name: "Copy" });
    await fireEvent.click(buttons[0] as HTMLElement);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${ORIGIN}/mcp`));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
  });

  it("copies the Claude Code command", async () => {
    render(Help);
    const buttons = screen.getAllByRole("button", { name: "Copy" });
    await fireEvent.click(buttons[1] as HTMLElement);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        `claude mcp add --transport http soundbucket ${ORIGIN}/mcp`,
      ),
    );
  });
});
