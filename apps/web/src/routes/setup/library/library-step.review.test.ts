// Review test: the server's "no objects found" warning (a wrong or wrong-case folder) reaches the admin.
import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { toast } from "$lib/ui/toast.svelte";
import Page from "./+page.svelte";

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));

afterEach(() => vi.restoreAllMocks());

describe("/setup/library (review)", () => {
  it("shows the server's warning when the pre-filled folder has no files", async () => {
    session.me = { id: "u1", isAdmin: true, libraries: [] } as never;
    const warning = 'no objects found under prefix "audiobooks/" in the media bucket';
    const lib = vi.spyOn(api, "createLibrary").mockResolvedValue({
      library: { id: "l9" },
      warnings: [warning],
    } as never);
    vi.spyOn(session, "refresh").mockResolvedValue("signed-in");
    render(Page);
    await fireEvent.input(await screen.findByLabelText("Bucket prefix"), {
      target: { value: "audiobooks/" },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Create library" }));
    await waitFor(() =>
      expect(lib).toHaveBeenCalledWith({ name: "Audiobooks", kind: "book", prefix: "audiobooks/" }),
    );
    const shown = [...toast.items.map((t) => t.text), document.body.textContent ?? ""].join(" ");
    expect(shown).toContain("no objects found");
  });
});
