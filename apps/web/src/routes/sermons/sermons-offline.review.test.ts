import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ sermons: vi.fn(), completed: { list: [] as unknown[] } }));

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$app/state", () => ({ page: { url: new URL("http://x/sermons"), params: {} } }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { sermons: h.sermons },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({
  downloads: {
    get completed() {
      return h.completed.list;
    },
    isDownloaded: (id: string) =>
      h.completed.list.some((r) => (r as { itemId: string }).itemId === id),
    recordOf: (id: string) => h.completed.list.find((r) => (r as { itemId: string }).itemId === id),
  },
}));

import { ApiError } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import { progressStore } from "$lib/progress.svelte";
import { sermonAsItem } from "$lib/sermons";
import { sermonDetail } from "$lib/testing/sermon-fixtures";
import Sermons from "./+page.svelte";

afterEach(cleanup);

/**
 * Re-review. Downloaded sermons were taken out of the Books offline list and the Home offline rows
 * (rightly: they are not books), and the Downloads page rows are not links. The Sermons list is
 * then the only place a member with no connection can open a sermon they downloaded.
 */
describe("Sermons list with no connection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    progressStore.clear();
    session.status = "signed-in";
    session.me = {
      libraries: [
        {
          id: "l-sermons",
          name: "Messages",
          kind: "sermon",
          bookLayout: "folders",
          role: "listener",
          canDownload: true,
        },
      ],
    } as never;
    session.onlineFlag = false;
    session.networkFailed = false;
    h.sermons.mockRejectedValue(new ApiError({ kind: "network", message: "offline" }));
    h.completed.list = [
      {
        itemId: "s1",
        detail: sermonAsItem(
          sermonDetail({ id: "s1", libraryId: "l-sermons", title: "Faith Alone" }),
        ),
      },
    ];
  });

  it("lists the downloaded sermons, linked to /sermons/<id>", async () => {
    render(Sermons);
    const link = await screen.findByRole("link", { name: /Faith Alone/ });
    expect(link).toHaveAttribute("href", "/sermons/s1");
  });
});
