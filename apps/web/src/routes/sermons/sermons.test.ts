import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ sermons: vi.fn() }));

vi.mock("$app/navigation", () => ({ goto: vi.fn() }));
vi.mock("$app/state", () => ({ page: { url: new URL("http://x/sermons"), params: {} } }));
vi.mock("$lib/api/client", async (orig) => ({
  ...(await orig<typeof import("$lib/api/client")>()),
  api: { sermons: h.sermons },
}));
vi.mock("$lib/offline/downloads.svelte", () => ({ downloads: { isDownloaded: () => false } }));

import { session } from "$lib/auth/session.svelte";
import { progressStore } from "$lib/progress.svelte";
import { facets, sermon } from "$lib/testing/sermon-fixtures";
import Sermons from "./+page.svelte";

const all = [
  sermon({ id: "s1", title: "Faith Alone", preachedOn: "1985-03-10" }),
  sermon({
    id: "s2",
    title: "Hope",
    series: { id: "r1", name: "Romans", position: 2 },
    preachedOn: "1990",
    progress: { positionMs: 1_200_000, durationMs: 2_400_000, played: false, updatedAt: 5 },
  }),
  sermon({
    id: "s3",
    title: "Grace",
    preacher: { id: "p2", name: "Teacher Sample" },
    preachedOn: null,
    progress: { positionMs: 2_400_000, durationMs: 2_400_000, played: true, updatedAt: 6 },
  }),
];

beforeEach(() => {
  vi.clearAllMocks();
  progressStore.clear();
  session.onlineFlag = true;
  session.networkFailed = false;
  session.status = "signed-in";
  h.sermons.mockResolvedValue({ items: all, total: 3, facets });
});
afterEach(cleanup);

const lastQuery = () => h.sermons.mock.calls.at(-1)?.[0] as Record<string, unknown>;

describe("Sermons list", () => {
  it("loads newest-first with rows linking to /sermons/<id>", async () => {
    render(Sermons);
    const link = await screen.findByRole("link", { name: /Faith Alone/ });
    expect(link).toHaveAttribute("href", "/sermons/s1");
    expect(h.sermons.mock.calls[0]?.[0]).toMatchObject({
      status: "all",
      sort: "newest",
      limit: 50,
      offset: 0,
    });
    expect(within(link).getByText("Pastor Example")).toBeInTheDocument();
    expect(within(link).getByText(/Mar 10, 1985/)).toBeInTheDocument();
    expect(within(link).getByText(/40m/)).toBeInTheDocument();
  });

  it("shows series in the byline, a progress percent and a Played badge", async () => {
    render(Sermons);
    const hope = await screen.findByRole("link", { name: /Hope/ });
    expect(within(hope).getByText("Pastor Example · Romans")).toBeInTheDocument();
    expect(within(hope).getByText(/50%/)).toBeInTheDocument();
    const grace = screen.getByRole("link", { name: /Grace/ });
    expect(within(grace).getByText("Played")).toBeInTheDocument();
  });

  it("offers preacher and series chips from the facets", async () => {
    render(Sermons);
    await screen.findByRole("link", { name: /Faith Alone/ });
    const preachers = screen.getByRole("group", { name: "Preacher" });
    expect(
      within(preachers)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Pastor Example", "Teacher Sample"]);
    expect(
      within(screen.getByRole("group", { name: "Series" })).getByRole("button", { name: "Romans" }),
    ).toBeInTheDocument();
  });

  it("filters by preacher, and a second tap clears it", async () => {
    render(Sermons);
    await screen.findByRole("link", { name: /Faith Alone/ });
    const chip = within(screen.getByRole("group", { name: "Preacher" })).getByRole("button", {
      name: "Teacher Sample",
    });
    await fireEvent.click(chip);
    await waitFor(() => expect(lastQuery()).toMatchObject({ preacher: "p2", offset: 0 }));
    expect(chip).toHaveAttribute("aria-pressed", "true");
    await fireEvent.click(chip);
    await waitFor(() => expect(lastQuery().preacher).toBeUndefined());
  });

  it("filters by series and drops the series when another preacher is chosen", async () => {
    render(Sermons);
    await screen.findByRole("link", { name: /Faith Alone/ });
    await fireEvent.click(
      within(screen.getByRole("group", { name: "Series" })).getByRole("button", { name: "Romans" }),
    );
    await waitFor(() => expect(lastQuery()).toMatchObject({ series: "r1" }));
    await fireEvent.click(
      within(screen.getByRole("group", { name: "Preacher" })).getByRole("button", {
        name: "Teacher Sample",
      }),
    );
    await waitFor(() => expect(lastQuery()).toMatchObject({ preacher: "p2" }));
    expect(lastQuery().series).toBeUndefined();
  });

  it("filters by status and changes the sort", async () => {
    render(Sermons);
    await screen.findByRole("link", { name: /Faith Alone/ });
    const status = screen.getByRole("group", { name: "Status" });
    await fireEvent.click(within(status).getByRole("button", { name: "Unplayed" }));
    await waitFor(() => expect(lastQuery()).toMatchObject({ status: "unplayed" }));
    await fireEvent.click(within(status).getByRole("button", { name: "In progress" }));
    await waitFor(() => expect(lastQuery()).toMatchObject({ status: "inprogress" }));
    await fireEvent.change(screen.getByLabelText("Sort"), { target: { value: "title" } });
    await waitFor(() => expect(lastQuery()).toMatchObject({ sort: "title" }));
  });

  it("searches after a pause", async () => {
    render(Sermons);
    await screen.findByRole("link", { name: /Faith Alone/ });
    await fireEvent.input(screen.getByLabelText("Search sermons"), { target: { value: "hope" } });
    await waitFor(() => expect(lastQuery()).toMatchObject({ q: "hope" }));
  });

  it("says when nothing matches and when there are no sermons at all", async () => {
    h.sermons.mockResolvedValue({ items: [], total: 0, facets: { preachers: [], series: [] } });
    render(Sermons);
    expect(await screen.findByText("No sermons yet.")).toBeInTheDocument();
    await fireEvent.input(screen.getByLabelText("Search sermons"), { target: { value: "zzz" } });
    expect(await screen.findByText(/No sermons match/)).toBeInTheDocument();
  });

  it("shows an error with a retry when the server cannot be reached", async () => {
    h.sermons.mockRejectedValueOnce(new Error("boom"));
    render(Sermons);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load sermons.");
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: /Faith Alone/ })).toBeInTheDocument();
  });
});
