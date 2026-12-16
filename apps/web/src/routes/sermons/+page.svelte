<script lang="ts">
import type { ItemDetail, SermonFacets, SermonSummary, SermonsQuery } from "@soundbucket/api";
import { untrack } from "svelte";
import { api } from "$lib/api/client";
import { session } from "$lib/auth/session.svelte";
import InfiniteScroll from "$lib/music/InfiniteScroll.svelte";
import { Paged } from "$lib/music/paged.svelte";
import { downloads } from "$lib/offline/downloads.svelte";
import { applySermonProgress, isSermonLibrary, itemAsSermon } from "$lib/sermons";
import Chip from "$lib/ui/Chip.svelte";
import Icon from "$lib/ui/Icon.svelte";
import SermonRow from "$lib/ui/SermonRow.svelte";

type Status = NonNullable<SermonsQuery["status"]>;
type Sort = NonNullable<SermonsQuery["sort"]>;

const PAGE = 50;
const STATUSES: { id: Status; label: string }[] = [
  { id: "all", label: "All" },
  { id: "unplayed", label: "Unplayed" },
  { id: "inprogress", label: "In progress" },
  { id: "played", label: "Played" },
];
const SORTS: { id: Sort; label: string }[] = [
  { id: "newest", label: "Newest first" },
  { id: "oldest", label: "Oldest first" },
  { id: "title", label: "Title" },
];

let qInput = $state("");
let q = $state("");
let status = $state<Status>("all");
let sort = $state<Sort>("newest");
let preacher = $state<string | null>(null);
let series = $state<string | null>(null);
let facets = $state<SermonFacets>({ preachers: [], series: [] });

// Debounce the search box.
$effect(() => {
  const v = qInput.trim();
  const t = setTimeout(() => {
    q = v;
  }, 250);
  return () => clearTimeout(t);
});

const list = new Paged<SermonSummary>(async (offset, signal) => {
  const query: Partial<SermonsQuery> = { limit: PAGE, offset, status, sort };
  if (q) query.q = q;
  if (preacher) query.preacher = preacher;
  if (series) query.series = series;
  const r = await api.sermons(query, signal);
  applySermonProgress(r.items);
  facets = r.facets;
  // A series the chosen preacher does not have is no longer a filter.
  if (series && !r.facets.series.some((s) => s.id === series)) series = null;
  return { items: r.items, total: r.total };
}, "sermons");

// Refetch from the top whenever a filter changes (or the connection comes back).
$effect(() => {
  void [q, status, sort, preacher, series, session.offline];
  untrack(() => list.reset());
  return () => list.stop();
});

function pickPreacher(id: string): void {
  preacher = preacher === id ? null : id;
  series = null;
}
function pickSeries(id: string): void {
  series = series === id ? null : id;
}

// With no connection only downloaded sermons can play: list those from their stored copies.
const offlineItems = $derived.by((): SermonSummary[] => {
  if (!session.offline) return [];
  const needle = q.toLowerCase();
  let items = downloads.completed
    .map((r) => r.detail as ItemDetail)
    .filter((d) => isSermonLibrary(d.libraryId))
    .map((d) => itemAsSermon(d) as SermonSummary);
  if (needle)
    items = items.filter(
      (s) =>
        s.title.toLowerCase().includes(needle) ||
        (s.preacher?.name.toLowerCase().includes(needle) ?? false),
    );
  if (preacher) items = items.filter((s) => s.preacher?.id === preacher);
  if (series) items = items.filter((s) => s.series?.id === series);
  if (status === "played") items = items.filter((s) => s.progress?.played);
  if (status === "unplayed")
    items = items.filter((s) => !s.progress?.played && !s.progress?.positionMs);
  if (status === "inprogress")
    items = items.filter((s) => !s.progress?.played && (s.progress?.positionMs ?? 0) > 0);
  const key = (s: SermonSummary) => s.preachedOn ?? "";
  if (sort === "title") items.sort((a, b) => a.title.localeCompare(b.title));
  else if (sort === "oldest")
    items.sort((a, b) => key(a).localeCompare(key(b)) || a.addedAt - b.addedAt);
  else items.sort((a, b) => key(b).localeCompare(key(a)) || b.addedAt - a.addedAt);
  return items;
});
const shown = $derived(session.offline ? offlineItems : list.items);
const empty = $derived(
  session.offline
    ? offlineItems.length === 0
    : !list.loading && !list.error && list.items.length === 0,
);
const filtered = $derived(!!q || !!preacher || !!series || status !== "all");
</script>

<svelte:head><title>Sermons · SoundBucket</title></svelte:head>

<div class="sermons">
  <header><h1 class="page-title">Sermons</h1></header>

  <div class="search">
    <label class="sr-only" for="sermon-search">Search sermons</label>
    <Icon name="search" size={18} />
    <input
      id="sermon-search"
      type="search"
      placeholder="Search title, preacher or series"
      bind:value={qInput}
    />
  </div>

  {#if facets.preachers.length > 0}
    <div class="chips" role="group" aria-label="Preacher">
      {#each facets.preachers as p (p.id)}
        <Chip label={p.name} pressed={preacher === p.id} onclick={() => pickPreacher(p.id)} />
      {/each}
    </div>
  {/if}
  {#if facets.series.length > 0}
    <div class="chips" role="group" aria-label="Series">
      {#each facets.series as s (s.id)}
        <Chip label={s.name} pressed={series === s.id} onclick={() => pickSeries(s.id)} />
      {/each}
    </div>
  {/if}

  <div class="chips" role="group" aria-label="Status">
    {#each STATUSES as c (c.id)}
      <Chip label={c.label} pressed={status === c.id} onclick={() => (status = c.id)} />
    {/each}
  </div>
  <div class="sortrow">
    <label for="sermon-sort">Sort</label>
    <select id="sermon-sort" bind:value={sort}>
      {#each SORTS as s (s.id)}<option value={s.id}>{s.label}</option>{/each}
    </select>
  </div>

  {#if empty}
    <p class="empty">
      {filtered ? "No sermons match. Try another filter or search." : "No sermons yet."}
    </p>
  {:else}
    <ul class="rows">
      {#each shown as s (s.id)}
        <li><SermonRow item={s} /></li>
      {/each}
    </ul>
  {/if}
  {#if !session.offline}<InfiniteScroll {list} />{/if}
</div>

<style>
  .sermons { padding: 20px 16px 24px; }
  .search { margin-top: 12px; height: 48px; border-radius: 24px; background: var(--chip); display: flex; align-items: center; gap: 8px; padding: 0 14px; color: var(--muted); }
  .search input { flex: 1; min-width: 0; height: 44px; background: none; border: 0; color: var(--text); font-size: 16px; }
  .search:focus-within { outline: 2px solid var(--accent); }
  .chips { display: flex; gap: 8px; margin-top: 12px; overflow-x: auto; scrollbar-width: none; padding-bottom: 2px; }
  .chips::-webkit-scrollbar { display: none; }
  .sortrow { margin-top: 12px; display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); }
  .sortrow select { height: 36px; border-radius: 8px; background: var(--chip); color: var(--text); border: 0; padding: 0 8px; font-size: 14px; }
  .rows { list-style: none; margin: 12px -16px 0; padding: 0; }
  @media (min-width: 1100px) {
    .rows { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 8px; }
  }
  .empty { margin: 40px 0; text-align: center; font-size: 14px; color: var(--muted); }
</style>
